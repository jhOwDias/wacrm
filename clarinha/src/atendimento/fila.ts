import { createHash } from 'node:crypto';
import type { Db, Executor } from '../nucleo/db.ts';
import { sanitizarErro, transacao } from '../nucleo/db.ts';
import { lerOperacao, liberadoNoPiloto, type Ambiente, type Operacao } from '../nucleo/config.ts';
import { alertar, auditar } from '../nucleo/registro.ts';
import { validarMensagemCliente } from './modelos.ts';
import { destinoInternoValido, setorPorId } from './roteamento.ts';
import { mesmoTelefone } from '../nucleo/texto.ts';
import type { Transporte } from '../integracoes/transporte.ts';

/** Finalidades de mérito: bloqueadas quando há transferência ativa ou pausa. */
const FINALIDADES_MERITO = new Set(['resposta_merito', 'aviso_evento', 'alteracao_evento', 'pedido_documento', 'lembrete_evento']);

export interface ItemFila {
  finalidade: string;
  destinatarioTipo: 'cliente' | 'setor';
  destinatario: string;
  setorId?: string | null;
  protocoloId?: string | null;
  eventoId?: string | null;
  eventoVersao?: number | null;
  conversaId?: string | null;
  texto: string;
  /** Identidade do fato que gerou a mensagem (evento, protocolo, mensagem recebida...). */
  chave: string;
  motivo: string;
}

export interface ResultadoEnfileirar {
  id: string | null;
  status: string;
  duplicada: boolean;
  motivo: string;
}

export function chaveIdempotencia(i: ItemFila, modo: string): string {
  return createHash('sha256')
    .update([i.chave, i.eventoVersao ?? 0, i.destinatario, i.finalidade, modo].join('|'))
    .digest('hex');
}

export async function enfileirar(c: Executor, amb: Ambiente, i: ItemFila, op?: Operacao): Promise<ResultadoEnfileirar> {
  op = op ?? (await lerOperacao(c));
  // Piloto: cliente liberado no .env recebe resposta real mesmo com Dry Run ligado.
  const previa = op.dry_run && !liberadoNoPiloto(amb, i.destinatarioTipo, i.destinatario);
  const modo = previa ? 'dry_run' : 'real';
  let status = previa ? 'previa' : 'pendente';
  let motivo = i.motivo;

  if (i.destinatarioTipo === 'cliente') {
    const v = validarMensagemCliente(i.texto);
    if (!v.ok) {
      status = 'bloqueado';
      motivo = `validador: ${v.motivos.join(', ')}`;
    }
    if (mesmoTelefone(i.destinatario, amb.numeroClarinha)) {
      status = 'bloqueado';
      motivo = 'destino é o próprio número da Clarinha';
    }
  } else {
    const setor = await setorPorId(c, i.setorId ?? null);
    if (!destinoInternoValido(setor, amb.numeroClarinha) || !mesmoTelefone(setor.whatsapp_e164, i.destinatario)) {
      status = 'bloqueado';
      motivo = 'destino interno inválido (não cadastrado, inativo ou número da Clarinha)';
    }
  }
  if (op.parada_emergencia && status !== 'bloqueado') {
    status = 'bloqueado';
    motivo = 'parada de emergência ativa';
  }

  const idem = chaveIdempotencia(i, modo);
  const r = await c.query(
    `INSERT INTO fila_saida (idempotencia, modo, finalidade, destinatario_tipo, destinatario_e164, setor_id,
        protocolo_id, evento_id, evento_versao, conversa_id, texto, status, motivo)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     ON CONFLICT (idempotencia) DO NOTHING RETURNING id`,
    [idem, modo, i.finalidade, i.destinatarioTipo, i.destinatario, i.setorId ?? null, i.protocoloId ?? null,
     i.eventoId ?? null, i.eventoVersao ?? null, i.conversaId ?? null, i.texto, status, motivo],
  );
  if (!r.rowCount) {
    const ex = await c.query('SELECT id, status FROM fila_saida WHERE idempotencia = $1', [idem]);
    return { id: ex.rows[0]?.id ?? null, status: ex.rows[0]?.status ?? 'desconhecido', duplicada: true, motivo: 'duplicada' };
  }
  if (status === 'bloqueado') await alertar(c, 'mensagem_bloqueada', 'aviso', `Mensagem bloqueada antes da fila: ${motivo}`, r.rows[0].id);
  return { id: r.rows[0].id, status, duplicada: false, motivo };
}

/** Cancela itens ainda não enviados de um evento (versões antigas ou evento cancelado). */
export async function cancelarItensEvento(c: Executor, eventoId: string, motivo: string, versaoAtual?: number): Promise<number> {
  const r = await c.query(
    `UPDATE fila_saida SET status='cancelado', motivo=$2, atualizado=now()
     WHERE evento_id=$1 AND status IN ('pendente','falha','previa')
       AND ($3::int IS NULL OR coalesce(evento_versao,0) < $3)`,
    [eventoId, motivo, versaoAtual ?? null],
  );
  return r.rowCount ?? 0;
}

export interface ResultadoDespacho {
  enviados: number;
  falhas: number;
  cancelados: number;
  motivoParado?: string;
}

/** Números liberados no piloto, com e sem o nono dígito (o CRM pode trazer qualquer um dos dois). */
function variantesPiloto(amb: Ambiente): string[] {
  const out = new Set<string>();
  for (const n of amb.numerosLiberados) {
    out.add(n);
    if (n.length === 14 && n[5] === '9') out.add(n.slice(0, 5) + n.slice(6));
    if (n.length === 13) out.add(n.slice(0, 5) + '9' + n.slice(5));
  }
  return [...out];
}

/** Por que a saída real está parada (ou null se pode enviar). */
export function motivoSaidaParada(op: Operacao, amb: Ambiente): string | null {
  if (op.parada_emergencia) return 'parada de emergência ativa';
  if (op.dry_run) return 'Dry Run ligado';
  if (!op.autonomo) return 'modo autônomo desligado';
  if (!amb.permitirEnvioReal) return 'envio real não autorizado no .env (CLARINHA_PERMITIR_ENVIO_REAL)';
  return null;
}

/**
 * Despacha itens reais. Antes de cada envio confere de novo: modo, parada, destino,
 * identidade/bloqueio, pausa, transferência ativa e atualização do evento.
 */
export async function despacharFila(db: Db, amb: Ambiente, transporte: Transporte, limite = 20): Promise<ResultadoDespacho> {
  const res: ResultadoDespacho = { enviados: 0, falhas: 0, cancelados: 0 };
  for (let n = 0; n < limite; n++) {
    const feito = await transacao(db, async (c) => {
      const op = await lerOperacao(c);
      const parado = motivoSaidaParada(op, amb);
      // Piloto: com a saída geral parada (exceto parada de emergência), só saem itens para clientes liberados.
      const piloto = !!parado && !op.parada_emergencia && amb.numerosLiberados.length > 0;
      if (parado && !piloto) {
        res.motivoParado = parado;
        return false;
      }
      const r = await c.query(
        `SELECT * FROM fila_saida WHERE modo='real' AND status IN ('pendente','falha') AND proxima_tentativa <= now()
           AND ($1::boolean = false OR (destinatario_tipo='cliente' AND destinatario_e164 = ANY($2::text[])))
         ORDER BY criado LIMIT 1 FOR UPDATE SKIP LOCKED`,
        [piloto, variantesPiloto(amb)],
      );
      const item = r.rows[0];
      if (!item) { if (parado) res.motivoParado = parado; return false; }
      // Conferência dupla: no piloto, nada fora da lista sai.
      if (piloto && !liberadoNoPiloto(amb, item.destinatario_tipo, item.destinatario_e164)) return false;
      const bloqueio = await rechecarAntesDeEnviar(c, amb, item);
      if (bloqueio) {
        await c.query(`UPDATE fila_saida SET status='cancelado', motivo=$2, atualizado=now() WHERE id=$1`, [item.id, bloqueio]);
        await auditar(c, 'sistema', 'envio_cancelado', 'fila_saida', item.id, { motivo: bloqueio });
        res.cancelados++;
        return true;
      }
      try {
        const { provedorId } = await transporte.enviar(item.destinatario_e164, item.texto, item.idempotencia);
        await c.query(
          `UPDATE fila_saida SET status='aceito', provedor_id=$2, tentativas=tentativas+1, ultimo_erro=NULL, atualizado=now() WHERE id=$1`,
          [item.id, provedorId],
        );
        res.enviados++;
      } catch (e) {
        const tent = item.tentativas + 1;
        const esgotou = tent >= item.max_tentativas;
        await c.query(
          `UPDATE fila_saida SET status=$2, tentativas=$3::int, ultimo_erro=$4,
             proxima_tentativa = now() + ($3::int * interval '1 minute'), atualizado=now() WHERE id=$1`,
          [item.id, esgotou ? 'esgotada' : 'falha', tent, sanitizarErro(e)],
        );
        await alertar(c, esgotou ? 'envio_esgotado' : 'envio_falhou', esgotou ? 'critico' : 'aviso',
          `Falha no envio ao ${item.destinatario_tipo} (${item.finalidade}), tentativa ${tent}/${item.max_tentativas}.`, item.id);
        res.falhas++;
      }
      return true;
    });
    if (!feito) break;
  }
  return res;
}

async function rechecarAntesDeEnviar(c: Executor, amb: Ambiente, item: Record<string, any>): Promise<string | null> {
  if (item.destinatario_tipo === 'setor') {
    const setor = await setorPorId(c, item.setor_id);
    if (!destinoInternoValido(setor, amb.numeroClarinha)) return 'setor inválido no momento do envio';
    if (!mesmoTelefone(setor.whatsapp_e164, item.destinatario_e164)) return 'número do setor mudou desde o registro';
    return null;
  }
  if (mesmoTelefone(item.destinatario_e164, amb.numeroClarinha)) return 'destino é a Clarinha';
  if (item.conversa_id) {
    const cv = (await c.query(
      `SELECT cv.pausada, cl.bloqueado FROM conversas cv LEFT JOIN clientes cl ON cl.id = cv.cliente_id WHERE cv.id=$1`,
      [item.conversa_id],
    )).rows[0];
    if (cv?.bloqueado) return 'cliente com bloqueio local';
    if (cv?.pausada && FINALIDADES_MERITO.has(item.finalidade)) return 'conversa pausada';
  }
  if (FINALIDADES_MERITO.has(item.finalidade) && item.conversa_id) {
    const t = await c.query(
      `SELECT 1 FROM protocolos WHERE conversa_id=$1 AND estado IN ('aberto','pendente_triagem','assumido') AND criado > $2`,
      [item.conversa_id, item.criado],
    );
    if (t.rowCount) return 'transferência ativa para humano';
  }
  if (item.evento_id) {
    const ev = (await c.query('SELECT versao, status, data_hora FROM eventos WHERE id=$1', [item.evento_id])).rows[0];
    if (!ev) return 'evento não existe mais';
    if (item.finalidade !== 'cancelamento_evento') {
      if (ev.versao !== item.evento_versao) return 'evento foi atualizado (versão obsoleta)';
      if (ev.status !== 'agendado') return `evento ${ev.status}`;
      if (ev.data_hora && new Date(ev.data_hora) < new Date()) return 'evento já vencido';
    }
  }
  return null;
}

/** Repete apenas os itens que falharam de um protocolo. Nunca reenvia o que foi aceito. */
export async function repetirFalhas(c: Executor, protocoloId: string, ator: string): Promise<number> {
  const r = await c.query(
    `UPDATE fila_saida SET status='pendente', max_tentativas = tentativas + 3, proxima_tentativa=now(), atualizado=now()
     WHERE protocolo_id=$1 AND modo='real' AND status IN ('falha','esgotada') RETURNING id`,
    [protocoloId],
  );
  await auditar(c, ator, 'repetir_falhas', 'protocolo', protocoloId, { itens: r.rowCount });
  return r.rowCount ?? 0;
}

/** Atualização de status vinda do provedor (entregue). Entregue não significa lido nem atendido. */
export async function marcarEntregue(c: Executor, provedorId: string): Promise<void> {
  await c.query(`UPDATE fila_saida SET status='entregue', atualizado=now() WHERE provedor_id=$1 AND status='aceito'`, [provedorId]);
}
