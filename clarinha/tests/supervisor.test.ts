import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ambienteTeste, bancoNovo, CrmFicticio, rede } from './apoio.ts';
import type { Db } from '../src/nucleo/db.ts';
import { gravarOperacao, lerOperacao, type Ambiente } from '../src/nucleo/config.ts';
import { supervisionar, ultimaSupervisao, JANELA_DEDUPE_MS, type OpcoesSupervisor } from '../src/supervisor.ts';
import { ReceptorCrm } from '../src/integracoes/recepcao.ts';
import { ClienteCrm } from '../src/integracoes/crm.ts';

let db: Db;
let dir: string;
const amb = ambienteTeste();
const ambCrm = ambienteTeste({ CRM_API_KEY: 'cwk_token_ficticio_de_teste', CRM_URL: 'https://crm.exemplo.test/functions/v1/cw-api', CRM_RECEBER: 'sim', CRM_INTERVALO_SEG: '15' });
const ambAstrea = ambienteTeste({ ASTREA_CLIENT_ID: 'id-ficticio', ASTREA_CLIENT_SECRET: 'segredo-ficticio' });
const PILOTO = '+5567900000001';
const ambPiloto = ambienteTeste({ CLARINHA_NUMEROS_LIBERADOS: PILOTO });

const rodar = async (a: Ambiente = amb, agora = new Date(), o: OpcoesSupervisor = {}) =>
  supervisionar(db, a, await lerOperacao(db), agora, { dirDados: dir, syncMin: 15, ...o });
const chaves = (xs: { chave: string }[]) => xs.map((x) => x.chave).sort();
const achado = async (chave: string, a: Ambiente = amb, o: OpcoesSupervisor = {}) => (await rodar(a, new Date(), o)).find((x) => x.chave === chave);
const minAtras = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

async function limpar() {
  await db.query(`DELETE FROM fila_saida; DELETE FROM mensagens; DELETE FROM protocolos; DELETE FROM conversas; DELETE FROM alertas; DELETE FROM sincronizacoes;
    DELETE FROM config WHERE chave IN ('crm_ultimo_ciclo_ok','crm_inicio','supervisor_ultima'); DELETE FROM crm_conversas;`);
  await gravarOperacao(db, 'dry_run', true);
  await gravarOperacao(db, 'autonomo', false);
  await gravarOperacao(db, 'parada_emergencia', false);
  await rm(path.join(dir, 'astrea-refresh.bin'), { force: true });
}

async function itemFila(modo: string, status: string, criadoMin: number, atualizadoMin = criadoMin) {
  await db.query(
    `INSERT INTO fila_saida (idempotencia, modo, finalidade, destinatario_tipo, destinatario_e164, texto, status, motivo, criado, atualizado)
     VALUES (gen_random_uuid()::text, $1, 'resposta', 'cliente', '+5567900000009', 'Olá', $2, 'teste', $3, $4)`,
    [modo, status, minAtras(criadoMin), minAtras(atualizadoMin)],
  );
}

async function conversa(tel: string, msgs: ['entrada' | 'saida', number][], pausada = false): Promise<string> {
  const id = (await db.query(`INSERT INTO conversas (telefone_e164, pausada) VALUES ($1,$2) RETURNING id`, [tel, pausada])).rows[0].id;
  for (const [d, m] of msgs) await db.query(`INSERT INTO mensagens (conversa_id, direcao, texto, criado) VALUES ($1,$2,'x',$3)`, [id, d, minAtras(m)]);
  return id;
}

async function protocolo(estado: string, criadoMin: number, conversaId: string | null = null, setorId: string | null = null) {
  await db.query(
    `INSERT INTO protocolos (conversa_id, telefone_e164, setor_id, motivo, verificacao, nome_exibicao, proximo_passo, assunto_chave, estado, criado)
     VALUES ($1,'+5567900000009',$2,'m','v','n','p','a',$3,$4)`,
    [conversaId, setorId, estado, minAtras(criadoMin)],
  );
}

async function sync(status: string, minConcluido: number | null, minAtividade = minConcluido ?? 0, erro: string | null = null) {
  await db.query(
    `INSERT INTO sincronizacoes (tipo, etapa, status, concluido, ultima_atividade, iniciado, erro_sanitizado) VALUES ('incremental','x',$1,$2,$3,$4,$5)`,
    [status, minConcluido === null ? null : minAtras(minConcluido), minAtras(minAtividade), minAtras(minAtividade + 1), erro],
  );
}

async function tokenAstrea(diasAtras = 0) {
  const f = path.join(dir, 'astrea-refresh.bin');
  await writeFile(f, 'cifrado');
  const d = new Date(Date.now() - diasAtras * 86400_000);
  await utimes(f, d, d);
}

before(async () => {
  db = await bancoNovo();
  dir = await mkdtemp(path.join(os.tmpdir(), 'clarinha-sup-'));
});
after(async () => {
  await db.end();
  await rm(dir, { recursive: true, force: true });
});
beforeEach(limpar);

describe('Supervisor: base sem problemas', () => {
  it('nada a apontar numa base limpa e o resultado fica para o painel', async () => {
    assert.deepEqual(await rodar(), []);
    const u = await ultimaSupervisao(db);
    assert.ok(u?.ultima_execucao);
    assert.deepEqual(u?.achados, []);
  });
});

describe('Supervisor: recebimento pelo CRM', () => {
  it('não avisa com o recebimento desligado', async () => {
    await db.query(`INSERT INTO config (chave, valor) VALUES ('crm_ultimo_ciclo_ok', to_jsonb($1::text))`, [minAtras(60)]);
    assert.equal(await achado('crm_recepcao_parada', amb), undefined);
  });
  it('não avisa com o último ciclo recente (até 3× o intervalo)', async () => {
    await db.query(`INSERT INTO config (chave, valor) VALUES ('crm_ultimo_ciclo_ok', to_jsonb($1::text))`, [new Date(Date.now() - 30_000).toISOString()]);
    assert.equal(await achado('crm_recepcao_parada', ambCrm), undefined);
  });
  it('avisa (crítico) com o último ciclo mais antigo que 3× o intervalo', async () => {
    await db.query(`INSERT INTO config (chave, valor) VALUES ('crm_ultimo_ciclo_ok', to_jsonb($1::text))`, [new Date(Date.now() - 50_000).toISOString()]);
    const a = await achado('crm_recepcao_parada', ambCrm);
    assert.equal(a?.gravidade, 'critico');
    assert.match(a!.texto, /Recebimento pelo CRM parado/);
  });
  it('sem nenhum ciclo: avisa só depois de 3× o intervalo desde o início do processo', async () => {
    assert.equal(await achado('crm_recepcao_parada', ambCrm, { inicioProcesso: new Date() }), undefined);
    assert.match((await achado('crm_recepcao_parada', ambCrm, { inicioProcesso: new Date(Date.now() - 120_000) }))!.texto, /nunca concluiu/);
  });
  it('o ciclo bem-sucedido do receptor grava a marca e o aviso some', async () => {
    const crm = new CrmFicticio();
    await new ReceptorCrm(db, ambCrm, new ClienteCrm(ambCrm.crm!, crm.fetch)).ciclo();
    const ok = (await db.query(`SELECT valor FROM config WHERE chave='crm_ultimo_ciclo_ok'`)).rows[0]?.valor;
    assert.ok(ok && Date.now() - new Date(ok).getTime() < 10_000);
    assert.equal(await achado('crm_recepcao_parada', ambCrm), undefined);
  });
});

describe('Supervisor: fila de saída', () => {
  it('prévias do Dry Run não são falhas nem pendências', async () => {
    await itemFila('dry_run', 'previa', 30);
    assert.deepEqual(await rodar(), []);
  });
  it('falha real na última hora: atenção; tentativas esgotadas: crítico', async () => {
    await itemFila('real', 'falha', 20, 5);
    assert.equal((await achado('fila_falhas'))?.gravidade, 'atencao');
    await itemFila('real', 'esgotada', 20, 5);
    const a = await achado('fila_falhas');
    assert.equal(a?.gravidade, 'critico');
    assert.match(a!.texto, /2 envio\(s\) com falha/);
  });
  it('falha com mais de 1 hora não conta', async () => {
    await itemFila('real', 'esgotada', 120, 90);
    assert.equal(await achado('fila_falhas'), undefined);
  });
  it('pendente real há mais de 10 min avisa, com o motivo da saída parada', async () => {
    await itemFila('real', 'pendente', 5);
    assert.equal(await achado('fila_pendente'), undefined);
    await itemFila('real', 'pendente', 11);
    const a = await achado('fila_pendente');
    assert.equal(a?.gravidade, 'critico');
    assert.match(a!.texto, /1 mensagem\(ns\) aguardando envio.*Dry Run ligado/);
  });
});

describe('Supervisor: Astrea', () => {
  it('sem Astrea configurado nada é verificado', async () => {
    assert.deepEqual(await rodar(amb), []);
  });
  it('sem token salvo: crítico', async () => {
    const a = (await rodar(ambAstrea)).find((x) => x.chave === 'astrea_token');
    assert.equal(a?.gravidade, 'critico');
    assert.match(a!.texto, /sem autorização/);
  });
  it('token com mais de 30 dias: expirado', async () => {
    await tokenAstrea(31);
    assert.match((await achado('astrea_token', ambAstrea))!.texto, /expirada/);
  });
  it('última sincronização recusada por token: avisa', async () => {
    await tokenAstrea(1);
    await sync('concluida', 40);
    await sync('falha', null, 5, 'token [oculto], expirado ou sessão revogada: autorize de novo');
    assert.ok(await achado('astrea_token', ambAstrea));
  });
  it('sincronização em dia não avisa; atrasada (> 2× o intervalo) avisa', async () => {
    await tokenAstrea(1);
    await sync('concluida', 20);
    assert.deepEqual(await rodar(ambAstrea), []);
    await db.query('DELETE FROM sincronizacoes');
    await sync('concluida', 31);
    assert.equal((await achado('astrea_sync_atrasada', ambAstrea))?.gravidade, 'atencao');
  });
  it('autorizado e nenhuma sincronização concluída: avisa (fora da carência)', async () => {
    await tokenAstrea(0);
    assert.equal(await achado('astrea_sync_atrasada', ambAstrea), undefined);
    await tokenAstrea(1);
    assert.match((await achado('astrea_sync_atrasada', ambAstrea))!.texto, /nenhuma sincronização/);
  });
  it('executando sem progresso por mais de 60 min: travada', async () => {
    await tokenAstrea(1);
    await sync('concluida', 10);
    await sync('executando', null, 30);
    assert.equal(await achado('astrea_sync_travada', ambAstrea), undefined);
    await sync('executando', null, 61);
    assert.match((await achado('astrea_sync_travada', ambAstrea))!.texto, /sem progresso/);
  });
});

describe('Supervisor: conversas e protocolos', () => {
  it('cliente do piloto sem resposta há mais de 10 min: crítico, com telefone mascarado', async () => {
    await conversa(PILOTO, [['entrada', 12]]);
    const a = await achado('conversas_sem_resposta', ambPiloto);
    assert.equal(a?.gravidade, 'critico');
    assert.ok(!a!.texto.includes(PILOTO) && a!.texto.includes('*****'));
  });
  it('não avisa: fora do piloto em Dry Run, já respondido, recente, pausado ou com protocolo ativo', async () => {
    await conversa('+5567900000002', [['entrada', 12]]);           // não liberado; Dry Run = só prévias
    await conversa(PILOTO, [['entrada', 12], ['saida', 11]]);       // respondido
    assert.equal(await achado('conversas_sem_resposta', ambPiloto), undefined);
    await db.query('DELETE FROM mensagens; DELETE FROM conversas');
    await conversa(PILOTO, [['entrada', 5]]);                       // recente
    assert.equal(await achado('conversas_sem_resposta', ambPiloto), undefined);
    await db.query('DELETE FROM mensagens; DELETE FROM conversas');
    await conversa(PILOTO, [['entrada', 12]], true);                // pausada pelo painel
    assert.equal(await achado('conversas_sem_resposta', ambPiloto), undefined);
    await db.query('DELETE FROM mensagens; DELETE FROM conversas');
    const id = await conversa(PILOTO, [['entrada', 12]]);
    await protocolo('assumido', 12, id, 'trabalhista');              // humano cuidando
    assert.equal(await achado('conversas_sem_resposta', ambPiloto), undefined);
  });
  it('com saída real ligada vale para qualquer número; com parada de emergência não', async () => {
    const ambReal = ambienteTeste({ CLARINHA_PERMITIR_ENVIO_REAL: 'sim' });
    await conversa('+5567900000002', [['entrada', 12]]);
    assert.equal(await achado('conversas_sem_resposta', ambReal), undefined); // Dry Run ainda ligado
    await gravarOperacao(db, 'dry_run', false);
    await gravarOperacao(db, 'autonomo', true);
    assert.ok(await achado('conversas_sem_resposta', ambReal));
    await gravarOperacao(db, 'parada_emergencia', true);
    assert.equal(await achado('conversas_sem_resposta', ambReal), undefined);
  });
  it('protocolo sem setor há mais de 2 h: atenção', async () => {
    await protocolo('pendente_triagem', 60);
    await protocolo('aberto', 180, null, 'trabalhista');
    assert.equal(await achado('protocolos_sem_setor'), undefined);
    await protocolo('pendente_triagem', 121);
    const a = await achado('protocolos_sem_setor');
    assert.equal(a?.gravidade, 'atencao');
    assert.match(a!.texto, /^1 protocolo/);
  });
});

describe('Supervisor: alertas críticos sem resolução', () => {
  it('crítico aberto há mais de 30 min avisa; recente, resolvido, aviso ou do próprio supervisor não', async () => {
    const ins = (tipo: string, sev: string, min: number, resolvido = false) => db.query(
      `INSERT INTO alertas (tipo, severidade, mensagem, criado, resolvido_em) VALUES ($1,$2,'m',$3,$4)`,
      [tipo, sev, minAtras(min), resolvido ? new Date().toISOString() : null]);
    await ins('envio_esgotado', 'critico', 10);
    await ins('sincronizacao_falhou', 'critico', 60, true);
    await ins('envio_falhou', 'aviso', 60);
    await ins('supervisor:fila_pendente', 'critico', 60);
    assert.equal(await achado('alertas_criticos_abertos'), undefined);
    await ins('crm_recepcao_falhou', 'critico', 31);
    const a = await achado('alertas_criticos_abertos');
    assert.equal(a?.gravidade, 'critico');
    assert.match(a!.texto, /crm_recepcao_falhou/);
  });
});

describe('Supervisor: alertas, dedupe e resolução automática', () => {
  const alertasSup = async () => (await db.query(`SELECT * FROM alertas WHERE tipo LIKE 'supervisor:%' ORDER BY id`)).rows;

  it('cria um alerta por chave, com a severidade certa', async () => {
    await itemFila('real', 'pendente', 11);
    await protocolo('pendente_triagem', 121);
    await rodar();
    const al = await alertasSup();
    assert.deepEqual(al.map((a) => [a.tipo, a.severidade]).sort(), [['supervisor:fila_pendente', 'critico'], ['supervisor:protocolos_sem_setor', 'aviso']]);
  });
  it('a mesma chave gera no máximo um alerta a cada 6 h, mesmo resolvida e repetida', async () => {
    await itemFila('real', 'pendente', 11);
    const t0 = new Date();
    await rodar(amb, t0);
    await rodar(amb, new Date(t0.getTime() + 15 * 60_000));
    assert.equal((await alertasSup()).length, 1);
    // alguém resolve pelo painel e o problema continua: não repete antes de 6 h
    await db.query(`UPDATE alertas SET resolvido_em=now(), resolvido_por='equipe@exemplo.test' WHERE tipo LIKE 'supervisor:%'`);
    await rodar(amb, new Date(t0.getTime() + 60 * 60_000));
    assert.equal((await alertasSup()).length, 1);
    // passadas 6 h, avisa de novo
    await rodar(amb, new Date(t0.getTime() + JANELA_DEDUPE_MS + 60_000));
    assert.equal((await alertasSup()).length, 2);
  });
  it('resolve sozinho os próprios alertas quando o problema some, e só eles', async () => {
    await db.query(`INSERT INTO alertas (tipo, severidade, mensagem) VALUES ('envio_falhou','aviso','m')`);
    await itemFila('real', 'pendente', 11);
    await rodar();
    assert.equal((await alertasSup())[0].resolvido_em, null);
    await db.query(`UPDATE fila_saida SET status='aceito'`);
    const achados = await rodar();
    assert.deepEqual(chaves(achados), []);
    const [a] = await alertasSup();
    assert.ok(a.resolvido_em);
    assert.equal(a.resolvido_por, 'supervisor');
    assert.equal((await db.query(`SELECT resolvido_em FROM alertas WHERE tipo='envio_falhou'`)).rows[0].resolvido_em, null);
  });
  it('nunca envia nada: não cria itens na fila nem acessa a rede', async () => {
    const antes = rede.tentativasExternas;
    await itemFila('real', 'esgotada', 20, 5);
    await conversa(PILOTO, [['entrada', 12]]);
    await rodar(ambPiloto);
    assert.equal(rede.tentativasExternas, antes);
    assert.equal(Number((await db.query('SELECT count(*) n FROM fila_saida')).rows[0].n), 1);
  });
  it('com registrar:false só calcula', async () => {
    await itemFila('real', 'pendente', 11);
    assert.deepEqual(chaves(await rodar(amb, new Date(), { registrar: false })), ['fila_pendente']);
    assert.equal((await alertasSup()).length, 0);
    assert.equal(await ultimaSupervisao(db), null);
  });
});
