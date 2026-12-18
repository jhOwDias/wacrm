import { stat } from 'node:fs/promises';
import path from 'node:path';
import type { Executor } from './nucleo/db.ts';
import { liberadoNoPiloto, type Ambiente, type Operacao } from './nucleo/config.ts';
import { mascararTelefone } from './nucleo/texto.ts';
import { motivoSaidaParada } from './atendimento/fila.ts';

/**
 * Supervisor: confere periodicamente a saúde de toda a Clarinha e levanta alertas claros.
 * Só lê o banco (e a data do arquivo do token do Astrea) e grava alertas e o próprio resultado.
 * NUNCA envia mensagem a WhatsApp nem ao CRM, e nunca muda modo, Dry Run, piloto ou credenciais.
 */
export interface Achado {
  chave: string;
  gravidade: 'critico' | 'atencao';
  texto: string;
}

export interface OpcoesSupervisor {
  /** Intervalo da sincronização incremental do Astrea, em minutos (CLARINHA_SYNC_MIN). */
  syncMin?: number;
  /** Pasta onde fica o refresh_token cifrado do Astrea (CLARINHA_DIR_DADOS). */
  dirDados?: string;
  /** Quando o processo começou: sem nenhum ciclo do CRM registrado, conta a partir daqui. */
  inicioProcesso?: Date;
  /** Grava alertas e o resultado (padrão). false = só calcula. */
  registrar?: boolean;
}

/** Prefixo do tipo dos alertas do supervisor: só esses são resolvidos automaticamente por ele. */
export const PREFIXO_ALERTA = 'supervisor:';
/** Mesma chave gera no máximo um alerta a cada 6 h. */
export const JANELA_DEDUPE_MS = 6 * 3600_000;
/** refresh_token do Astrea vale 30 dias e é rotativo (o arquivo é regravado a cada renovação). */
const VALIDADE_REFRESH_MS = 30 * 86400_000;
const MIN = 60_000;

const t = (d: Date) => d.toISOString();
const fmtMin = (ms: number) => {
  const m = Math.round(ms / MIN);
  return m >= 120 ? `${Math.round(m / 60)} h` : `${m} min`;
};

export async function supervisionar(c: Executor, amb: Ambiente, op: Operacao, agora = new Date(), o: OpcoesSupervisor = {}): Promise<Achado[]> {
  const achados: Achado[] = [];
  const syncMin = o.syncMin ?? Number(process.env.CLARINHA_SYNC_MIN || 15);
  const dirDados = o.dirDados ?? (process.env.CLARINHA_DIR_DADOS || '/dados');
  const antes = (ms: number) => t(new Date(agora.getTime() - ms));

  // 1. Recebimento pelo CRM.
  if (amb.crm?.receber) {
    const limite = 3 * amb.crm.intervaloSeg * 1000;
    const ok = (await c.query(`SELECT valor FROM config WHERE chave='crm_ultimo_ciclo_ok'`)).rows[0]?.valor as string | undefined;
    const base = ok ? new Date(ok) : o.inicioProcesso ?? null;
    if (base && agora.getTime() - base.getTime() > limite) {
      achados.push({
        chave: 'crm_recepcao_parada', gravidade: 'critico',
        texto: ok
          ? `Recebimento pelo CRM parado: o último ciclo bem-sucedido foi há ${fmtMin(agora.getTime() - base.getTime())} (esperado a cada ${amb.crm.intervaloSeg} s). Mensagens de clientes podem estar sem resposta.`
          : `Recebimento pelo CRM nunca concluiu um ciclo desde o início do serviço (há ${fmtMin(agora.getTime() - base.getTime())}). Confira o token e a conexão do CRM.`,
      });
    }
  }

  // 2. Fila de saída (só itens reais: prévias do Dry Run não são falhas).
  const falhas = (await c.query(
    `SELECT count(*)::int n, count(*) FILTER (WHERE status='esgotada')::int esgotadas FROM fila_saida
     WHERE modo='real' AND status IN ('falha','esgotada') AND atualizado > $1`, [antes(60 * MIN)],
  )).rows[0];
  if (falhas.n > 0) {
    achados.push({
      chave: 'fila_falhas', gravidade: falhas.esgotadas > 0 ? 'critico' : 'atencao',
      texto: `${falhas.n} envio(s) com falha na última hora` + (falhas.esgotadas ? `, ${falhas.esgotadas} com tentativas esgotadas` : '') + '. Veja "Falhas e alertas".',
    });
  }
  const pend = (await c.query(
    `SELECT count(*)::int n, min(criado) mais_antigo FROM fila_saida WHERE modo='real' AND status='pendente' AND criado < $1`, [antes(10 * MIN)],
  )).rows[0];
  if (pend.n > 0) {
    const parado = motivoSaidaParada(op, amb);
    achados.push({
      chave: 'fila_pendente', gravidade: 'critico',
      texto: `${pend.n} mensagem(ns) aguardando envio há mais de 10 min (a mais antiga há ${fmtMin(agora.getTime() - new Date(pend.mais_antigo).getTime())})` +
        (parado ? `. Saída real parada: ${parado}.` : '.'),
    });
  }

  // 3. Astrea.
  if (amb.astrea) {
    const token = await estadoTokenAstrea(c, dirDados, agora);
    if (token.problema) achados.push({ chave: 'astrea_token', gravidade: 'critico', texto: token.problema });
    const travada = (await c.query(
      `SELECT tipo, etapa, iniciado, ultima_atividade FROM sincronizacoes WHERE status='executando' AND ultima_atividade < $1 ORDER BY iniciado LIMIT 1`,
      [antes(60 * MIN)],
    )).rows[0];
    if (travada) {
      achados.push({
        chave: 'astrea_sync_travada', gravidade: 'atencao',
        texto: `Sincronização ${travada.tipo} do Astrea parada na etapa "${travada.etapa}" sem progresso há ${fmtMin(agora.getTime() - new Date(travada.ultima_atividade).getTime())}.`,
      });
    }
    if (!token.problema) {
      const limite = 2 * syncMin * MIN;
      const ult = (await c.query(`SELECT max(coalesce(concluido, ultima_atividade)) m FROM sincronizacoes WHERE status='concluida'`)).rows[0]?.m as Date | null;
      if (ult && agora.getTime() - new Date(ult).getTime() > limite) {
        achados.push({
          chave: 'astrea_sync_atrasada', gravidade: 'atencao',
          texto: `Sincronização do Astrea atrasada: a última concluída foi há ${fmtMin(agora.getTime() - new Date(ult).getTime())} (esperada a cada ${syncMin} min). Agenda e andamentos podem estar desatualizados.`,
        });
      } else if (!ult && token.desde && agora.getTime() - token.desde.getTime() > limite) {
        achados.push({
          chave: 'astrea_sync_atrasada', gravidade: 'atencao',
          texto: 'Astrea autorizado, mas nenhuma sincronização foi concluída ainda. Rode a importação inicial em "Conexões e sincronização".',
        });
      }
    }
  }

  // 4a. Clientes sem resposta: só números que recebem respostas reais (saída real ligada, ou piloto).
  if (!op.parada_emergencia) {
    const saidaReal = motivoSaidaParada(op, amb) === null;
    if (saidaReal || amb.numerosLiberados.length) {
      const rs = (await c.query(
        `SELECT cv.telefone_e164, e.criado FROM conversas cv
         JOIN LATERAL (SELECT direcao, criado FROM mensagens m WHERE m.conversa_id=cv.id ORDER BY m.criado DESC, m.id DESC LIMIT 1) e ON true
         WHERE e.direcao='entrada' AND e.criado < $1 AND e.criado > $2 AND NOT cv.pausada
           AND NOT EXISTS (SELECT 1 FROM protocolos p WHERE p.conversa_id=cv.id AND p.estado IN ('aberto','pendente_triagem','assumido'))
         ORDER BY e.criado`,
        [antes(10 * MIN), antes(24 * 60 * MIN)],
      )).rows.filter((r) => saidaReal || liberadoNoPiloto(amb, 'cliente', r.telefone_e164));
      if (rs.length) {
        achados.push({
          chave: 'conversas_sem_resposta', gravidade: 'critico',
          texto: `${rs.length} cliente(s) sem resposta há mais de 10 min: ${rs.slice(0, 5).map((r) => mascararTelefone(r.telefone_e164)).join(', ')}${rs.length > 5 ? '…' : ''}.`,
        });
      }
    }
  }

  // 4b. Protocolos sem setor (triagem) há mais de 2 h.
  const tri = (await c.query(
    `SELECT count(*)::int n, min(numero) primeiro FROM protocolos
     WHERE (estado='pendente_triagem' OR (estado='aberto' AND setor_id IS NULL)) AND criado < $1`, [antes(120 * MIN)],
  )).rows[0];
  if (tri.n > 0) {
    achados.push({
      chave: 'protocolos_sem_setor', gravidade: 'atencao',
      texto: `${tri.n} protocolo(s) sem setor há mais de 2 h (ex.: nº ${tri.primeiro}). Defina o setor em "Revisão humana".`,
    });
  }

  // 5. Alertas críticos abertos, sem ninguém resolver, há mais de 30 min (exceto os do próprio supervisor).
  const crit = (await c.query(
    `SELECT tipo, count(*)::int n FROM alertas
     WHERE severidade='critico' AND resolvido_em IS NULL AND criado < $1 AND left(tipo, ${PREFIXO_ALERTA.length}) <> $2
     GROUP BY tipo ORDER BY tipo`, [antes(30 * MIN), PREFIXO_ALERTA],
  )).rows;
  if (crit.length) {
    const total = crit.reduce((s, r) => s + r.n, 0);
    achados.push({
      chave: 'alertas_criticos_abertos', gravidade: 'critico',
      texto: `${total} alerta(s) crítico(s) aberto(s) há mais de 30 min sem resolução (${crit.map((r) => r.tipo).join(', ')}).`,
    });
  }

  if (o.registrar !== false) await registrar(c, achados, agora);
  return achados;
}

/** Token do Astrea pelo arquivo cifrado do refresh_token (sem abrir) e pela última falha de sincronização. */
async function estadoTokenAstrea(c: Executor, dirDados: string, agora: Date): Promise<{ problema: string | null; desde: Date | null }> {
  let desde: Date | null = null;
  try {
    desde = (await stat(path.join(dirDados, 'astrea-refresh.bin'))).mtime;
  } catch {
    return { problema: 'Astrea sem autorização: nenhum token salvo. Autorize em "Conexões e sincronização".', desde: null };
  }
  if (agora.getTime() - desde.getTime() > VALIDADE_REFRESH_MS) {
    return { problema: 'Autorização do Astrea expirada (token com mais de 30 dias sem renovação). Autorize de novo em "Conexões e sincronização".', desde };
  }
  const ult = (await c.query(
    `SELECT status, erro_sanitizado FROM sincronizacoes WHERE status IN ('concluida','falha') ORDER BY iniciado DESC LIMIT 1`,
  )).rows[0];
  if (ult?.status === 'falha' && /autorize de novo|REFRESH_FALHOU|SEM_AUTORIZACAO|revogad/i.test(String(ult.erro_sanitizado ?? ''))) {
    return { problema: 'Token do Astrea inválido, expirado ou revogado (a última sincronização foi recusada). Autorize de novo em "Conexões e sincronização".', desde };
  }
  return { problema: null, desde };
}

/** Grava alertas (com dedupe de 6 h), resolve os que sumiram e guarda o resultado para o painel. */
async function registrar(c: Executor, achados: Achado[], agora: Date): Promise<void> {
  for (const a of achados) {
    const tipo = PREFIXO_ALERTA + a.chave;
    await c.query(
      `INSERT INTO alertas (tipo, severidade, mensagem, criado)
       SELECT $1,$2,$3,$4 WHERE NOT EXISTS (
         SELECT 1 FROM alertas WHERE tipo=$1 AND (resolvido_em IS NULL OR criado > $5))`,
      [tipo, a.gravidade === 'critico' ? 'critico' : 'aviso', a.texto, t(agora), t(new Date(agora.getTime() - JANELA_DEDUPE_MS))],
    );
  }
  await c.query(
    `UPDATE alertas SET resolvido_em=$1, resolvido_por='supervisor'
     WHERE left(tipo, ${PREFIXO_ALERTA.length})=$2 AND resolvido_em IS NULL AND NOT (tipo = ANY($3::text[]))`,
    [t(agora), PREFIXO_ALERTA, achados.map((a) => PREFIXO_ALERTA + a.chave)],
  );
  await c.query(
    `INSERT INTO config (chave, valor, atualizado) VALUES ('supervisor_ultima', $1::jsonb, now())
     ON CONFLICT (chave) DO UPDATE SET valor=EXCLUDED.valor, atualizado=now()`,
    [JSON.stringify({ ultima_execucao: t(agora), achados })],
  );
}

/** Último resultado do supervisor (para o painel). */
export async function ultimaSupervisao(c: Executor): Promise<{ ultima_execucao: string; achados: Achado[] } | null> {
  return (await c.query(`SELECT valor FROM config WHERE chave='supervisor_ultima'`)).rows[0]?.valor ?? null;
}
