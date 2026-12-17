import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from '../nucleo/db.ts';
import { sanitizarErro, transacao } from '../nucleo/db.ts';
import { gravarOperacao, lerOperacao, type Ambiente, type Operacao } from '../nucleo/config.ts';
import { alertar, auditar, criarPendencia } from '../nucleo/registro.ts';
import { hashCpf, cpfValido, mascararTelefone, normalizarNome, telefoneE164, formatarCnj, apenasDigitos } from '../nucleo/texto.ts';
import { Limitador } from '../nucleo/limitador.ts';
import { encerrarSessao, lerSessao, pode, trocarIngresso, type Papel, type Sessao } from './auth.ts';
import { receberMensagem } from '../atendimento/conversa.ts';
import { assumirProtocolo, repetirFalhasOuNada, resolverProtocolo } from './acoes.ts';
import { marcarEntregue, motivoSaidaParada } from '../atendimento/fila.ts';
import { normalizarCrm, normalizarEvolution, verificarAssinatura, verificarAssinaturaCrm, type ChaveSessao } from '../integracoes/webhook.ts';
import { processarEvento } from '../atendimento/agenda.ts';
import { classificarAtos } from '../atendimento/andamentos.ts';
import { tratarDocumentosDoAndamento } from '../atendimento/documentos.ts';
import { destinoInternoValido } from '../atendimento/roteamento.ts';

const DIR_PAINEL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'painel');
const FRASE_AUTORIZACAO = 'AUTORIZADO PELO ESCRITORIO';

export interface Dependencias {
  db: Db;
  amb: Ambiente;
  chave: ChaveSessao;
  limitador?: Limitador;
  /** Gatilho de sincronização (Astrea real), injetado pelo main. */
  sincronizar?: (tipo: 'inicial' | 'incremental') => Promise<unknown>;
  autorizarAstrea?: () => Promise<{ verification_uri_complete: string; user_code: string }>;
  /** Telefone E.164 de um contato do CRM (GET /api/v1/contacts/{id}). */
  buscarTelefoneCrm?: (contatoId: string) => Promise<string | null>;
}

class ErroHttp extends Error {
  status: number;
  constructor(status: number, msg: string) { super(msg); this.status = status; }
}

type Rota = (ctx: Ctx) => Promise<unknown>;
interface Ctx { req: http.IncomingMessage; res: http.ServerResponse; corpo: any; bruto: Buffer; params: string[]; url: URL; sessao: Sessao | null; d: Dependencias }

function cookies(req: http.IncomingMessage): Record<string, string> {
  return Object.fromEntries((req.headers.cookie ?? '').split(';').map((c) => c.trim().split('=')).filter((p) => p.length === 2));
}

function exigir(ctx: Ctx, papel: Papel = 'atendente'): Sessao {
  if (!ctx.sessao) throw new ErroHttp(401, 'Entre pelo ingresso descartável gerado no computador do escritório.');
  if (!pode(ctx.sessao.usuario, papel)) throw new ErroHttp(403, 'Sem permissão para esta ação.');
  if (ctx.req.method !== 'GET' && ctx.req.headers['x-csrf'] !== ctx.sessao.csrf) throw new ErroHttp(403, 'Proteção CSRF: recarregue o painel.');
  return ctx.sessao;
}

async function exigirDryRun(ctx: Ctx) {
  const op = await lerOperacao(ctx.d.db);
  if (!op.dry_run) throw new ErroHttp(409, 'O simulador só funciona com Dry Run ligado: mensagens de teste nunca entram na fila real.');
}

const rotas: [string, RegExp, Rota][] = [];
const r = (m: string, p: string, f: Rota) => rotas.push([m, new RegExp('^' + p.replace(/:id/g, '([\\w-]+)') + '$'), f]);

// ---------- públicas ----------
r('GET', '/saude', async ({ d }) => {
  await d.db.query('SELECT 1');
  const op = await lerOperacao(d.db);
  return { ok: true, dry_run: op.dry_run, parada_emergencia: op.parada_emergencia };
});
r('POST', '/api/entrar', async ({ d, corpo, res }) => {
  const t = await trocarIngresso(d.db, String(corpo?.token ?? ''));
  if (!t) throw new ErroHttp(401, 'Ingresso inválido, usado ou expirado. Gere outro pelo launcher.');
  res.setHeader('set-cookie', `clarinha_sessao=${t.cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=1800`);
  return { ok: true };
});
r('POST', '/webhook/whatsapp', async (ctx) => {
  const { d, req, bruto } = ctx;
  const v = verificarAssinatura(bruto, req.headers['x-clarinha-ts'] as string, req.headers['x-clarinha-assinatura'] as string, d.chave.chaves());
  if (!v.ok) {
    await alertar(d.db, 'webhook_invalido', 'aviso', `Webhook recusado: ${v.motivo}.`, null);
    throw new ErroHttp(401, 'recusado');
  }
  let j: unknown;
  try { j = JSON.parse(bruto.toString('utf8')); } catch { throw new ErroHttp(400, 'corpo inválido'); }
  const ev = normalizarEvolution(j);
  if (ev.tipo === 'ignorar') return { ignorado: ev.motivo };
  if (ev.tipo === 'entregue') { await marcarEntregue(d.db, ev.provedorId); return { ok: true }; }
  if (d.limitador && !(await d.limitador.permitir(ev.telefone))) {
    await alertar(d.db, 'excesso_mensagens', 'aviso', 'Excesso de mensagens de um mesmo número; descartadas temporariamente.', mascararTelefone(ev.telefone));
    return { ignorado: 'limite' };
  }
  const out = await receberMensagem(d.db, d.amb, ev);
  return { ok: true, ignorada: out.ignorada ?? null };
});

/**
 * Recebimento pelo CRM (wacrm). O CRM só entrega webhooks para https público: na ativação é
 * preciso um túnel/endereço público apontando para esta rota (decisão pendente do escritório).
 */
r('POST', '/webhook/crm', async ({ d, req, bruto }) => {
  if (!d.amb.crm) throw new ErroHttp(404, 'não encontrado');
  const v = verificarAssinaturaCrm(bruto, req.headers['x-wacrm-signature'] as string, d.amb.crm.segredoWebhook);
  if (!v.ok) {
    await alertar(d.db, 'webhook_invalido', 'aviso', `Webhook do CRM recusado: ${v.motivo}.`, null);
    throw new ErroHttp(401, 'recusado');
  }
  let j: unknown;
  try { j = JSON.parse(bruto.toString('utf8')); } catch { throw new ErroHttp(400, 'corpo inválido'); }
  const ev = normalizarCrm(j);
  if (ev.tipo === 'ignorar') return { ignorado: ev.motivo };
  const novo = await d.db.query(`INSERT INTO webhook_recebidos (chave) VALUES ($1) ON CONFLICT DO NOTHING`, [`crm:${ev.idEntrega}`]);
  if (!novo.rowCount) return { ignorado: 'entrega repetida' };
  if (ev.tipo === 'entregue') { await marcarEntregue(d.db, ev.provedorId); return { ok: true }; }
  // O evento traz só o contact_id: o telefone vem do próprio CRM (escopo contacts:read).
  if (!d.buscarTelefoneCrm) throw new ErroHttp(503, 'consulta de contato indisponível');
  const telefone = await d.buscarTelefoneCrm(ev.contatoId);
  if (!telefone) return { ignorado: 'contato sem telefone' };
  if (d.limitador && !(await d.limitador.permitir(telefone))) return { ignorado: 'limite' };
  const out = await receberMensagem(d.db, d.amb, { telefone, texto: ev.texto, provedorId: ev.provedorId, temMidia: ev.temMidia, temAudio: ev.temAudio });
  return { ok: true, ignorada: out.ignorada ?? null };
});

// ---------- sessão ----------
r('GET', '/api/eu', async (ctx) => { const s = exigir(ctx); return { ...s.usuario, csrf: s.csrf }; });
r('POST', '/api/sair', async (ctx) => {
  exigir(ctx);
  await encerrarSessao(ctx.d.db, cookies(ctx.req).clarinha_sessao);
  ctx.res.setHeader('set-cookie', 'clarinha_sessao=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  return { ok: true };
});

// ---------- visão geral / conexões ----------
r('GET', '/api/visao', async (ctx) => {
  exigir(ctx);
  const { db, amb } = ctx.d;
  const op = await lerOperacao(db);
  const q = async (sql: string) => Number((await db.query(sql)).rows[0].n);
  const sync = (await db.query(`SELECT * FROM sincronizacoes ORDER BY iniciado DESC LIMIT 1`)).rows[0] ?? null;
  const ultimaOk = (await db.query(`SELECT concluido FROM sincronizacoes WHERE status='concluida' ORDER BY iniciado DESC LIMIT 1`)).rows[0] ?? null;
  const batimento = (await db.query(`SELECT atualizado FROM config WHERE chave='ultimo_batimento'`)).rows[0]?.atualizado ?? null;
  return {
    operacao: op,
    saida_real_parada: motivoSaidaParada(op, amb),
    conexoes: {
      transporte: amb.transporte, envio_real_permitido_env: amb.permitirEnvioReal, evolution_configurada: !!amb.evolution, crm_configurado: !!amb.crm,
      astrea_configurado: !!amb.astrea, numero_clarinha: amb.numeroClarinha, ultimo_batimento: batimento,
    },
    contagens: {
      protocolos_abertos: await q(`SELECT count(*) n FROM protocolos WHERE estado IN ('aberto','pendente_triagem')`),
      pendencias: await q(`SELECT count(*) n FROM pendencias WHERE status='aberta'`),
      pendencias_altas: await q(`SELECT count(*) n FROM pendencias WHERE status='aberta' AND prioridade='alta'`),
      alertas: await q(`SELECT count(*) n FROM alertas WHERE resolvido_em IS NULL`),
      falhas_envio: await q(`SELECT count(*) n FROM fila_saida WHERE status IN ('falha','esgotada')`),
      previas: await q(`SELECT count(*) n FROM fila_saida WHERE modo='dry_run'`),
      processos: await q(`SELECT count(*) n FROM processos`),
      clientes: await q(`SELECT count(*) n FROM clientes`),
    },
    sincronizacao: sync && {
      tipo: sync.tipo, etapa: sync.etapa, status: sync.status, paginas: sync.paginas, contagens: sync.contagens,
      ultima_atividade: sync.ultima_atividade, erro: sync.erro_sanitizado, ultima_concluida: ultimaOk?.concluido ?? null,
    },
  };
});

// ---------- setores e rotas (alteração só por admin, com auditoria) ----------
r('GET', '/api/setores', async (ctx) => {
  exigir(ctx);
  const s = (await ctx.d.db.query('SELECT * FROM setores ORDER BY e_clarinha DESC, nome')).rows;
  const rt = (await ctx.d.db.query('SELECT * FROM rotas ORDER BY chave')).rows;
  return { setores: s, rotas: rt };
});
r('POST', '/api/setores', async (ctx) => {
  const s = exigir(ctx, 'admin');
  const { id, nome, descricao, whatsapp, ativo } = ctx.corpo ?? {};
  if (!/^[a-z0-9_]{2,40}$/.test(String(id))) throw new ErroHttp(400, 'Identificador inválido (use letras minúsculas, números e _).');
  if (id === 'clarinha') throw new ErroHttp(400, 'O número da Clarinha não é editável como setor.');
  const tel = whatsapp ? telefoneE164(String(whatsapp)) : null;
  if (whatsapp && !tel) throw new ErroHttp(400, 'WhatsApp inválido.');
  const prov = { id: String(id), nome: String(nome ?? id), whatsapp_e164: tel, e_clarinha: false, ativo: ativo !== false, validado: false };
  if (tel && !destinoInternoValido(prov, ctx.d.amb.numeroClarinha)) throw new ErroHttp(400, 'Esse número é o da Clarinha: não pode ser destino.');
  await transacao(ctx.d.db, async (c) => {
    const antes = (await c.query('SELECT * FROM setores WHERE id=$1', [id])).rows[0] ?? null;
    await c.query(
      `INSERT INTO setores (id, nome, descricao, whatsapp_e164, ativo, validado) VALUES ($1,$2,$3,$4,$5,false)
       ON CONFLICT (id) DO UPDATE SET nome=EXCLUDED.nome, descricao=EXCLUDED.descricao, whatsapp_e164=EXCLUDED.whatsapp_e164,
         ativo=EXCLUDED.ativo, validado = CASE WHEN setores.whatsapp_e164 IS DISTINCT FROM EXCLUDED.whatsapp_e164 THEN false ELSE setores.validado END,
         atualizado=now() WHERE NOT setores.e_clarinha`,
      [id, prov.nome, String(descricao ?? ''), tel, prov.ativo],
    );
    await auditar(c, s.usuario.email, 'setor_alterado', 'setor', String(id), { antes, depois: { nome: prov.nome, whatsapp: tel, ativo: prov.ativo } });
  });
  return { ok: true };
});
r('POST', '/api/setores/:id/validar', async (ctx) => {
  const s = exigir(ctx, 'admin');
  await ctx.d.db.query(`UPDATE setores SET validado=true WHERE id=$1 AND NOT e_clarinha`, [ctx.params[0]]);
  await auditar(ctx.d.db, s.usuario.email, 'setor_validado', 'setor', ctx.params[0], { nota: 'número testado e confirmado com o escritório' });
  return { ok: true };
});
r('POST', '/api/rotas', async (ctx) => {
  const s = exigir(ctx, 'admin');
  const { chave, setor_id, descricao } = ctx.corpo ?? {};
  if (setor_id === 'clarinha') throw new ErroHttp(400, 'A Clarinha não pode ser destino de rota.');
  await transacao(ctx.d.db, async (c) => {
    const antes = (await c.query('SELECT * FROM rotas WHERE chave=$1', [chave])).rows[0] ?? null;
    await c.query(
      `INSERT INTO rotas (chave, descricao, setor_id) VALUES ($1,$2,$3)
       ON CONFLICT (chave) DO UPDATE SET setor_id=EXCLUDED.setor_id, descricao=coalesce(NULLIF($2,''), rotas.descricao), atualizado=now()`,
      [String(chave), String(descricao ?? ''), setor_id || null],
    );
    await auditar(c, s.usuario.email, 'rota_alterada', 'rota', String(chave), { antes: antes?.setor_id ?? null, depois: setor_id || null });
  });
  return { ok: true };
});

// ---------- clientes (dados mascarados) ----------
r('GET', '/api/clientes', async (ctx) => {
  exigir(ctx);
  const q = normalizarNome(ctx.url.searchParams.get('q') ?? '');
  const rows = (await ctx.d.db.query(
    `SELECT cl.id, cl.nome, cl.cpf_final, cl.bloqueado, cl.identidade_confirmada_em, cl.origem,
       (SELECT json_agg(json_build_object('id',ct.id,'tel',ct.telefone_e164,'verificado',ct.verificado,'origem',ct.origem)) FROM contatos ct WHERE ct.cliente_id=cl.id AND ct.ativo) contatos,
       (SELECT count(*) FROM processo_clientes pc WHERE pc.cliente_id=cl.id) processos
     FROM clientes cl WHERE ($1 = '' OR cl.nome_normalizado LIKE '%' || $1 || '%') ORDER BY cl.nome LIMIT 100`, [q],
  )).rows;
  return rows.map((x: any) => ({
    ...x, cpf: x.cpf_final ? `***.***.***-${x.cpf_final}` : null, cpf_final: undefined,
    contatos: (x.contatos ?? []).map((c: any) => ({ ...c, tel: mascararTelefone(c.tel) })),
  }));
});
r('POST', '/api/clientes/:id/contato', async (ctx) => {
  const s = exigir(ctx, 'supervisor');
  const tel = telefoneE164(String(ctx.corpo?.telefone ?? ''));
  if (!tel) throw new ErroHttp(400, 'Telefone inválido.');
  await ctx.d.db.query(
    `INSERT INTO contatos (cliente_id, telefone_e164, origem, verificado, revisado_por) VALUES ($1,$2,'vinculo_local_revisado',true,$3)
     ON CONFLICT (cliente_id, telefone_e164) DO UPDATE SET verificado=true, ativo=true, revisado_por=$3`, [ctx.params[0], tel, s.usuario.email],
  );
  await auditar(ctx.d.db, s.usuario.email, 'vinculo_local_telefone', 'cliente', ctx.params[0], { tel: mascararTelefone(tel) });
  return { ok: true };
});
r('POST', '/api/clientes/:id/contato/remover', async (ctx) => {
  const s = exigir(ctx, 'supervisor');
  await ctx.d.db.query(`UPDATE contatos SET ativo=false WHERE id=$1 AND cliente_id=$2`, [ctx.corpo?.contato_id, ctx.params[0]]);
  await auditar(ctx.d.db, s.usuario.email, 'contato_desativado', 'cliente', ctx.params[0]);
  return { ok: true };
});
r('POST', '/api/clientes/:id/cpf', async (ctx) => {
  const s = exigir(ctx, 'admin');
  const cpf = apenasDigitos(String(ctx.corpo?.cpf ?? ''));
  if (!cpfValido(cpf)) throw new ErroHttp(400, 'CPF inválido.');
  await ctx.d.db.query(`UPDATE clientes SET cpf_hash=$2, cpf_final=$3, atualizado=now() WHERE id=$1`, [ctx.params[0], hashCpf(cpf, ctx.d.amb.pimentaCpf), cpf.slice(-2)]);
  await auditar(ctx.d.db, s.usuario.email, 'vinculo_local_cpf', 'cliente', ctx.params[0]);
  return { ok: true };
});
r('POST', '/api/clientes/:id/bloqueio', async (ctx) => {
  const s = exigir(ctx, 'supervisor');
  await ctx.d.db.query(`UPDATE clientes SET bloqueado=$2 WHERE id=$1`, [ctx.params[0], !!ctx.corpo?.bloqueado]);
  await auditar(ctx.d.db, s.usuario.email, 'cliente_bloqueio', 'cliente', ctx.params[0], { bloqueado: !!ctx.corpo?.bloqueado });
  return { ok: true };
});

// ---------- processos ----------
r('GET', '/api/processos', async (ctx) => {
  exigir(ctx);
  const q = apenasDigitos(ctx.url.searchParams.get('q') ?? '');
  const rows = (await ctx.d.db.query(
    `SELECT p.id, p.numero, p.tipo, p.classe, p.assunto, p.etiquetas, p.setor_id, p.setor_origem, p.setor_conflito, p.status, p.automacao_suspensa,
       p.atualizado_fonte, (SELECT string_agg(cl.nome, ', ') FROM processo_clientes pc JOIN clientes cl ON cl.id=pc.cliente_id WHERE pc.processo_id=p.id) clientes
     FROM processos p WHERE ($1 = '' OR p.numero LIKE '%' || $1 || '%') ORDER BY p.atualizado DESC LIMIT 200`, [q],
  )).rows;
  return rows.map((p: any) => ({ ...p, numero: p.numero ? formatarCnj(p.numero) : '' }));
});
r('POST', '/api/processos/:id/setor', async (ctx) => {
  const s = exigir(ctx, 'supervisor');
  const setor = ctx.corpo?.setor_id || null;
  if (setor === 'clarinha') throw new ErroHttp(400, 'A Clarinha não é setor de destino.');
  await ctx.d.db.query(`UPDATE processos SET setor_id=$2, setor_conflito=false, setor_origem='local_aprovado' WHERE id=$1`, [ctx.params[0], setor]);
  await auditar(ctx.d.db, s.usuario.email, 'setor_processo_aprovado', 'processo', ctx.params[0], { setor });
  return { ok: true };
});
r('POST', '/api/processos/:id/automacao', async (ctx) => {
  const s = exigir(ctx, 'supervisor');
  await ctx.d.db.query(`UPDATE processos SET automacao_suspensa=$2 WHERE id=$1`, [ctx.params[0], !!ctx.corpo?.suspensa]);
  await auditar(ctx.d.db, s.usuario.email, 'automacao_processo', 'processo', ctx.params[0], { suspensa: !!ctx.corpo?.suspensa });
  return { ok: true };
});

// ---------- agenda, documentos ----------
r('GET', '/api/agenda', async (ctx) => {
  exigir(ctx);
  return (await ctx.d.db.query(
    `SELECT e.id, e.tipo, e.versao, e.status, e.data_hora, e.fuso, e.modalidade, e.local, e.fonte_registro, e.detectado_em, e.aviso_enviado_em,
       e.importacao_inicial, e.revisao_pendente, e.duplicado_de, e.cliente_situacao, e.confirmado_em, p.numero
     FROM eventos e JOIN processos p ON p.id=e.processo_id ORDER BY e.data_hora NULLS LAST LIMIT 300`,
  )).rows;
});
r('POST', '/api/agenda/:id/liberar', async (ctx) => {
  const s = exigir(ctx, 'supervisor');
  await ctx.d.db.query(`UPDATE eventos SET revisao_pendente=false WHERE id=$1`, [ctx.params[0]]);
  await auditar(ctx.d.db, s.usuario.email, 'evento_revisado', 'evento', ctx.params[0]);
  return { ok: true };
});
r('GET', '/api/documentos', async (ctx) => {
  exigir(ctx);
  return (await ctx.d.db.query(
    `SELECT d.*, p.numero FROM pedidos_documentos d JOIN processos p ON p.id=d.processo_id ORDER BY d.criado DESC LIMIT 300`,
  )).rows;
});
r('POST', '/api/documentos/:id/status', async (ctx) => {
  const s = exigir(ctx, 'atendente');
  const st = String(ctx.corpo?.status);
  if (!['recebido', 'dispensado', 'solicitado', 'em_analise'].includes(st)) throw new ErroHttp(400, 'Status inválido.');
  await ctx.d.db.query(`UPDATE pedidos_documentos SET status=$2, atualizado=now() WHERE id=$1`, [ctx.params[0], st]);
  await auditar(ctx.d.db, s.usuario.email, 'documento_status', 'pedido_documento', ctx.params[0], { status: st });
  return { ok: true };
});

// ---------- protocolos de retorno ----------
r('GET', '/api/protocolos', async (ctx) => {
  exigir(ctx);
  return (await ctx.d.db.query(
    `SELECT pr.id, pr.numero, pr.telefone_e164, pr.setor_id, pr.rota_chave, pr.motivo, pr.verificacao, pr.nome_exibicao, pr.proximo_passo,
       pr.estado, pr.prioridade, pr.acrescimos, pr.assumido_por, pr.assumido_em, pr.criado, pr.alerta_prazo_em,
       (SELECT json_agg(json_build_object('para',f.destinatario_tipo,'finalidade',f.finalidade,'modo',f.modo,'status',f.status,'tentativas',f.tentativas,'erro',f.ultimo_erro,'texto',f.texto) ORDER BY f.criado)
          FROM fila_saida f WHERE f.protocolo_id=pr.id) mensagens
     FROM protocolos pr ORDER BY (pr.estado IN ('aberto','pendente_triagem')) DESC, pr.prioridade='alta' DESC, pr.criado DESC LIMIT 200`,
  )).rows;
});
r('POST', '/api/protocolos/:id/assumir', async (ctx) => {
  const s = exigir(ctx);
  await assumirProtocolo(ctx.d.db, ctx.params[0], s.usuario.email);
  return { ok: true };
});
r('POST', '/api/protocolos/:id/resolver', async (ctx) => {
  const s = exigir(ctx);
  await resolverProtocolo(ctx.d.db, ctx.params[0], s.usuario.email);
  return { ok: true };
});
r('POST', '/api/protocolos/:id/repetir', async (ctx) => {
  const s = exigir(ctx, 'supervisor');
  return { repetidas: await repetirFalhasOuNada(ctx.d.db, ctx.params[0], s.usuario.email) };
});
r('POST', '/api/protocolos/:id/setor', async (ctx) => {
  const s = exigir(ctx, 'supervisor');
  const setor = String(ctx.corpo?.setor_id ?? '');
  const op = await lerOperacao(ctx.d.db);
  const { definirSetorProtocolo } = await import('./acoes.ts');
  await definirSetorProtocolo(ctx.d.db, ctx.d.amb, op, ctx.params[0], setor, s.usuario.email);
  return { ok: true };
});

// ---------- fila, falhas, pendências, alertas ----------
r('GET', '/api/fila', async (ctx) => {
  exigir(ctx);
  const st = ctx.url.searchParams.get('status');
  return (await ctx.d.db.query(
    `SELECT id, modo, finalidade, destinatario_tipo, destinatario_e164, setor_id, status, motivo, tentativas, max_tentativas, ultimo_erro, texto, criado
     FROM fila_saida WHERE ($1::text IS NULL OR status=$1) ORDER BY criado DESC LIMIT 300`, [st],
  )).rows.map((x: any) => ({ ...x, destinatario_e164: x.destinatario_tipo === 'cliente' ? mascararTelefone(x.destinatario_e164) : x.destinatario_e164 }));
});
r('GET', '/api/pendencias', async (ctx) => {
  exigir(ctx);
  return (await ctx.d.db.query(`SELECT * FROM pendencias ORDER BY status='aberta' DESC, prioridade='alta' DESC, criado DESC LIMIT 300`)).rows;
});
r('POST', '/api/pendencias/:id/resolver', async (ctx) => {
  const s = exigir(ctx);
  await ctx.d.db.query(`UPDATE pendencias SET status='resolvida', resolvido_em=now(), resolvido_por=$2 WHERE id=$1`, [ctx.params[0], s.usuario.email]);
  await auditar(ctx.d.db, s.usuario.email, 'pendencia_resolvida', 'pendencia', ctx.params[0]);
  return { ok: true };
});
r('GET', '/api/alertas', async (ctx) => {
  exigir(ctx);
  return (await ctx.d.db.query(`SELECT * FROM alertas ORDER BY resolvido_em IS NULL DESC, criado DESC LIMIT 300`)).rows;
});
r('POST', '/api/alertas/:id/resolver', async (ctx) => {
  const s = exigir(ctx);
  await ctx.d.db.query(`UPDATE alertas SET resolvido_em=now(), resolvido_por=$2 WHERE id=$1`, [ctx.params[0], s.usuario.email]);
  return { ok: true };
});

// ---------- conversas: pausa por conversa ----------
r('GET', '/api/conversas', async (ctx) => {
  exigir(ctx);
  return (await ctx.d.db.query(
    `SELECT cv.id, cv.telefone_e164, cv.estado, cv.pausada, cv.ultima_atividade, cv.confirmado_em IS NOT NULL confirmada, cl.nome
     FROM conversas cv LEFT JOIN clientes cl ON cl.id=cv.cliente_id ORDER BY cv.ultima_atividade DESC LIMIT 200`,
  )).rows.map((x: any) => ({ ...x, telefone_e164: mascararTelefone(x.telefone_e164) }));
});
r('GET', '/api/conversas/:id/mensagens', async (ctx) => {
  exigir(ctx, 'supervisor');
  return (await ctx.d.db.query(`SELECT direcao, texto, criado FROM mensagens WHERE conversa_id=$1 ORDER BY id DESC LIMIT 50`, [ctx.params[0]])).rows;
});
r('POST', '/api/conversas/:id/pausa', async (ctx) => {
  const s = exigir(ctx);
  await ctx.d.db.query(`UPDATE conversas SET pausada=$2 WHERE id=$1`, [ctx.params[0], !!ctx.corpo?.pausada]);
  await auditar(ctx.d.db, s.usuario.email, ctx.corpo?.pausada ? 'conversa_pausada' : 'conversa_retomada', 'conversa', ctx.params[0]);
  return { ok: true };
});

// ---------- controles de operação ----------
r('POST', '/api/controle/parada', async (ctx) => {
  const ativa = !!ctx.corpo?.ativa;
  const s = exigir(ctx, ativa ? 'atendente' : 'admin');
  await transacao(ctx.d.db, async (c) => {
    await gravarOperacao(c, 'parada_emergencia', ativa);
    if (ativa) await c.query(`UPDATE fila_saida SET status='bloqueado', motivo='parada de emergência', atualizado=now() WHERE modo='real' AND status IN ('pendente','falha')`);
    await auditar(c, s.usuario.email, ativa ? 'parada_emergencia_ativada' : 'parada_emergencia_desativada');
  });
  return { ok: true };
});
r('POST', '/api/controle/dry-run', async (ctx) => {
  const ligar = !!ctx.corpo?.ligado;
  const s = exigir(ctx, ligar ? 'supervisor' : 'admin');
  if (!ligar) {
    if (!ctx.d.amb.permitirEnvioReal) throw new ErroHttp(409, 'Envio real não está autorizado no .env deste computador (CLARINHA_PERMITIR_ENVIO_REAL=sim).');
    if (String(ctx.corpo?.confirmacao ?? '').trim().toUpperCase() !== FRASE_AUTORIZACAO) throw new ErroHttp(400, `Digite "${FRASE_AUTORIZACAO}" para confirmar a autorização expressa.`);
    const naoValidados = (await ctx.d.db.query(`SELECT nome FROM setores WHERE ativo AND NOT e_clarinha AND whatsapp_e164 IS NOT NULL AND NOT validado`)).rows;
    if (naoValidados.length) throw new ErroHttp(409, `Valide antes os números: ${naoValidados.map((x: any) => x.nome).join(', ')}.`);
  }
  await gravarOperacao(ctx.d.db, 'dry_run', ligar);
  await auditar(ctx.d.db, s.usuario.email, ligar ? 'dry_run_ligado' : 'dry_run_desligado', null, null, { autorizacao: ligar ? null : FRASE_AUTORIZACAO });
  return { ok: true };
});
r('POST', '/api/controle/autonomo', async (ctx) => {
  const ligar = !!ctx.corpo?.ligado;
  const s = exigir(ctx, ligar ? 'admin' : 'supervisor');
  if (ligar) {
    const semRota = (await ctx.d.db.query(`SELECT chave FROM rotas WHERE setor_id IS NULL`)).rows;
    if (semRota.length) await alertar(ctx.d.db, 'rotas_pendentes', 'aviso', `Modo autônomo com rotas sem destino: ${semRota.map((x: any) => x.chave).join(', ')} (geram pendência interna).`);
  }
  await gravarOperacao(ctx.d.db, 'autonomo', ligar);
  await auditar(ctx.d.db, s.usuario.email, ligar ? 'autonomo_ligado' : 'autonomo_desligado');
  return { ok: true };
});
r('POST', '/api/controle/opcoes', async (ctx) => {
  const s = exigir(ctx, 'admin');
  const permitidas: (keyof Operacao)[] = ['prazo_assumir_min', 'max_tentativas_verificacao', 'expiracao_confirmacao_min', 'fonte_desatualizada_horas',
    'lembretes_extras', 'horas_evento_proximo', 'horas_sem_confirmacao', 'canal_documentos', 'mapa_etiquetas', 'concorrencia_sync', 'retencao_dias_mensagens'];
  for (const [k, v] of Object.entries(ctx.corpo ?? {})) {
    if (!permitidas.includes(k as keyof Operacao)) throw new ErroHttp(400, `Opção não alterável pelo painel: ${k}`);
    await gravarOperacao(ctx.d.db, k as keyof Operacao, v as never);
  }
  await auditar(ctx.d.db, s.usuario.email, 'opcoes_alteradas', null, null, ctx.corpo ?? {});
  return { ok: true };
});

// ---------- sincronização e Astrea ----------
r('GET', '/api/sincronizacoes', async (ctx) => {
  exigir(ctx);
  return (await ctx.d.db.query(
    `SELECT id, tipo, etapa, status, paginas, contagens, erro_sanitizado, ultima_atividade, iniciado, concluido FROM sincronizacoes ORDER BY iniciado DESC LIMIT 30`,
  )).rows;
});
r('POST', '/api/astrea/autorizar', async (ctx) => {
  exigir(ctx, 'admin');
  if (!ctx.d.autorizarAstrea) throw new ErroHttp(409, 'Astrea não configurado neste computador (.env).');
  return ctx.d.autorizarAstrea();
});
r('POST', '/api/astrea/sincronizar', async (ctx) => {
  const s = exigir(ctx, 'admin');
  if (!ctx.d.sincronizar) throw new ErroHttp(409, 'Astrea não configurado neste computador (.env).');
  const tipo = ctx.corpo?.tipo === 'inicial' ? 'inicial' : 'incremental';
  await auditar(ctx.d.db, s.usuario.email, 'sincronizacao_solicitada', null, null, { tipo });
  ctx.d.sincronizar(tipo).catch(() => {});
  return { iniciado: true };
});

// ---------- simulador (somente Dry Run) ----------
r('POST', '/api/simulador/mensagem', async (ctx) => {
  const s = exigir(ctx, 'supervisor');
  await exigirDryRun(ctx);
  const out = await receberMensagem(ctx.d.db, ctx.d.amb, {
    telefone: String(ctx.corpo?.telefone ?? ''), texto: String(ctx.corpo?.texto ?? ''), nomePerfil: ctx.corpo?.nome ?? null,
    temMidia: !!ctx.corpo?.midia, provedorId: `sim-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  });
  await auditar(ctx.d.db, s.usuario.email, 'simulador_mensagem', null, null, {});
  return out;
});
r('POST', '/api/simulador/evento', async (ctx) => {
  exigir(ctx, 'supervisor');
  await exigirDryRun(ctx);
  const b = ctx.corpo ?? {};
  const op = await lerOperacao(ctx.d.db);
  return transacao(ctx.d.db, (c) => processarEvento(c, ctx.d.amb, op, {
    origemId: `sim:${b.origem_id || Date.now()}`, processoId: b.processo_id, tipo: b.tipo === 'pericia' ? 'pericia' : 'audiencia',
    status: b.status === 'cancelado' ? 'cancelado' : 'agendado', dataHora: b.data_hora ? new Date(b.data_hora) : null, fuso: b.fuso || ctx.d.amb.fusoEscritorio,
    modalidade: b.modalidade || null, local: b.local || null, acesso: b.acesso || null, orientacoes: b.orientacoes || null,
    fonteRegistro: `simulador:${b.origem_id || Date.now()}`, dataPublicacao: null, primeiraDisponibilidade: null,
  }));
});
r('POST', '/api/simulador/andamento', async (ctx) => {
  exigir(ctx, 'supervisor');
  await exigirDryRun(ctx);
  const b = ctx.corpo ?? {};
  const op = await lerOperacao(ctx.d.db);
  return transacao(ctx.d.db, async (c) => {
    const categorias = classificarAtos(String(b.texto ?? ''));
    const fonte = `simulador:${Date.now()}`;
    const a = (await c.query(
      `INSERT INTO andamentos (processo_id, origem_id, fonte_registro, tipo_fonte, texto, categorias) VALUES ($1,$2,$2,'publicacao',$3,$4) RETURNING id`,
      [b.processo_id, fonte, String(b.texto ?? ''), categorias],
    )).rows[0];
    await c.query(`UPDATE processos SET atualizado_fonte=now() WHERE id=$1`, [b.processo_id]);
    if (categorias.includes('encerramento')) {
      await c.query(`UPDATE processos SET automacao_suspensa=true WHERE id=$1`, [b.processo_id]);
      await criarPendencia(c, 'processo_encerramento', 'Andamento indica encerramento: revisão humana.', `processo:${b.processo_id}`, 'alta');
    }
    const docs = await tratarDocumentosDoAndamento(c, ctx.d.amb, op, { id: a.id, processo_id: b.processo_id, texto: String(b.texto ?? ''), categorias, fonte_registro: fonte });
    return { categorias, documentos: docs };
  });
});
r('GET', '/api/previas', async (ctx) => {
  exigir(ctx);
  return (await ctx.d.db.query(
    `SELECT id, finalidade, destinatario_tipo, destinatario_e164, setor_id, status, motivo, texto, criado FROM fila_saida WHERE modo='dry_run' ORDER BY criado DESC LIMIT 100`,
  )).rows.map((x: any) => ({ ...x, destinatario_e164: x.destinatario_tipo === 'cliente' ? mascararTelefone(x.destinatario_e164) : x.destinatario_e164 }));
});

// ---------- auditoria ----------
r('GET', '/api/auditoria', async (ctx) => {
  exigir(ctx, 'supervisor');
  return (await ctx.d.db.query(`SELECT * FROM auditoria ORDER BY ts DESC LIMIT 300`)).rows;
});

const TIPOS: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

async function estatico(res: http.ServerResponse, arquivo: string) {
  const alvo = path.normalize(path.join(DIR_PAINEL, arquivo));
  if (!alvo.startsWith(DIR_PAINEL)) throw new ErroHttp(404, 'não encontrado');
  const conteudo = await readFile(alvo).catch(() => null);
  if (!conteudo) throw new ErroHttp(404, 'não encontrado');
  res.writeHead(200, { 'content-type': TIPOS[path.extname(alvo)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
  res.end(conteudo);
}

export function criarServidor(d: Dependencias): http.Server {
  return http.createServer(async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('content-security-policy', "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; form-action 'self'");
    const url = new URL(req.url ?? '/', 'http://local');
    try {
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/painel')) return void (await estatico(res, 'index.html'));
      if (req.method === 'GET' && url.pathname === '/entrar') return void (await estatico(res, 'entrar.html'));
      if (req.method === 'GET' && url.pathname.startsWith('/painel/')) return void (await estatico(res, url.pathname.slice('/painel/'.length)));
      const rota = rotas.find(([m, re]) => m === req.method && re.test(url.pathname));
      if (!rota) throw new ErroHttp(404, 'não encontrado');
      const partes: Buffer[] = [];
      let tam = 0;
      for await (const b of req) { tam += (b as Buffer).length; if (tam > 1_000_000) throw new ErroHttp(413, 'corpo grande demais'); partes.push(b as Buffer); }
      const bruto = Buffer.concat(partes);
      let corpo: any = null;
      if (bruto.length && !url.pathname.startsWith('/webhook/')) {
        try { corpo = JSON.parse(bruto.toString('utf8')); } catch { throw new ErroHttp(400, 'JSON inválido'); }
      }
      const sessao = url.pathname.startsWith('/api/') ? await lerSessao(d.db, cookies(req).clarinha_sessao) : null;
      const params = url.pathname.match(rota[1])!.slice(1);
      const out = await rota[2]({ req, res, corpo, bruto, params, url, sessao, d });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(out ?? null));
    } catch (e) {
      const status = e instanceof ErroHttp ? e.status : 500;
      if (status === 500) console.error('[http] erro:', sanitizarErro(e));
      if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ erro: e instanceof ErroHttp ? e.message : 'Erro interno. Veja os alertas.' }));
    }
  });
}
