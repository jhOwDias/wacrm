import type { Executor } from '../nucleo/db.ts';
import type { Ambiente, Operacao } from '../nucleo/config.ts';
import { alertar, auditar, criarPendencia } from '../nucleo/registro.ts';
import { telefoneExibicao } from '../nucleo/texto.ts';
import { M } from './modelos.ts';
import { enfileirar } from './fila.ts';
import { destinoInternoValido, setorDaRota, setorPorId, type Setor } from './roteamento.ts';

export interface PedidoEncaminhamento {
  conversaId: string | null;
  telefone: string;
  clienteId?: string | null;
  processoId?: string | null;
  /** Setor já determinado (responsável confirmado do caso). Tem prioridade sobre a rota. */
  setorId?: string | null;
  rotaChave?: string | null;
  motivo: string;
  verificacao: string;
  nomeExibicao: string;
  proximoPasso: string;
  assuntoChave: string;
  textoCliente?: string;
  /** O cliente já foi avisado na mesma resposta (ex.: fase do processo): não manda o aviso de encaminhamento. */
  semAvisoCliente?: boolean;
}

export interface ResultadoEncaminhamento {
  protocoloId: string;
  numero: number;
  novo: boolean;
  estado: 'aberto' | 'pendente_triagem' | 'assumido' | 'resolvido';
  textoCliente: string | null;
  setor: Setor | null;
}

export function resumoParaSetor(numero: number, p: PedidoEncaminhamento): string {
  return [
    `Retorno necessário • Protocolo ${numero}`,
    `Cliente — ${p.nomeExibicao}`,
    `WhatsApp de retorno — ${telefoneExibicao(p.telefone)}`,
    `Motivo — ${p.motivo}`,
    `Verificação — ${p.verificacao}`,
    `Próximo passo — ${p.proximoPasso}`,
  ].join('\n');
}

/**
 * Cria o protocolo e registra as DUAS mensagens (cliente e setor) na mesma transação.
 * Se já houver protocolo ativo do mesmo assunto, só acrescenta a informação.
 */
export async function encaminhar(c: Executor, amb: Ambiente, op: Operacao, p: PedidoEncaminhamento, textoAcrescimo?: string): Promise<ResultadoEncaminhamento> {
  const ativo = (await c.query(
    `SELECT * FROM protocolos WHERE telefone_e164=$1 AND assunto_chave=$2 AND estado IN ('aberto','pendente_triagem','assumido')
     ORDER BY criado DESC LIMIT 1`,
    [p.telefone, p.assuntoChave],
  )).rows[0];
  if (ativo) {
    if (textoAcrescimo) {
      await c.query(
        `UPDATE protocolos SET acrescimos = acrescimos || $2::jsonb WHERE id=$1`,
        [ativo.id, JSON.stringify([{ em: new Date().toISOString(), texto: textoAcrescimo.slice(0, 500) }])],
      );
    }
    return { protocoloId: ativo.id, numero: Number(ativo.numero), novo: false, estado: ativo.estado, textoCliente: null, setor: await setorPorId(c, ativo.setor_id) };
  }

  let setor: Setor | null = null;
  if (p.setorId) setor = await setorPorId(c, p.setorId);
  if (!setor && p.rotaChave) setor = await setorDaRota(c, p.rotaChave);
  const temDestino = destinoInternoValido(setor, amb.numeroClarinha);

  const estado = temDestino ? 'aberto' : 'pendente_triagem';
  const prot = (await c.query(
    `INSERT INTO protocolos (conversa_id, telefone_e164, cliente_id, processo_id, setor_id, rota_chave, motivo, verificacao,
       nome_exibicao, proximo_passo, assunto_chave, estado, prioridade)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id, numero`,
    [p.conversaId, p.telefone, p.clienteId ?? null, p.processoId ?? null, temDestino ? setor!.id : null, p.rotaChave ?? null,
     p.motivo, p.verificacao, p.nomeExibicao, p.proximoPasso, p.assuntoChave, estado, temDestino ? 'normal' : 'alta'],
  )).rows[0];
  const numero = Number(prot.numero);

  // Quando a Clarinha já disse ao cliente a fase do processo e que a equipe vai falar com ele (semAvisoCliente),
  // não repete o aviso "Vou encaminhar seu atendimento ao setor…" (decisão do escritório, 18/12/2026).
  const textoCliente = temDestino
    ? (p.semAvisoCliente ? null : p.textoCliente ?? M.encaminhadoSetor(setor!.nome, setor!.whatsapp_e164!))
    : p.clienteId ? M.encaminhadoParaRevisao() : M.encaminhadoSemDestino();

  if (textoCliente) {
    await enfileirar(c, amb, {
      finalidade: 'aviso_encaminhamento', destinatarioTipo: 'cliente', destinatario: p.telefone,
      protocoloId: prot.id, conversaId: p.conversaId, texto: textoCliente,
      chave: `protocolo:${prot.id}`, motivo: `encaminhamento: ${p.motivo}`,
    }, op);
  }

  if (temDestino) {
    await enfileirar(c, amb, {
      finalidade: 'resumo_setor', destinatarioTipo: 'setor', destinatario: setor!.whatsapp_e164!, setorId: setor!.id,
      protocoloId: prot.id, texto: resumoParaSetor(numero, p),
      chave: `protocolo:${prot.id}`, motivo: `rota ${p.rotaChave ?? 'responsável do caso'}`,
    }, op);
  } else {
    const desc = `Protocolo ${numero}: sem destino definido (rota ${p.rotaChave ?? 'não identificada'}). Motivo: ${p.motivo}`;
    await criarPendencia(c, 'rota_ausente', desc, `protocolo:${prot.id}`, 'alta');
    await alertar(c, 'rota_ausente', 'critico', desc, `protocolo:${prot.id}`);
  }
  await auditar(c, 'sistema', 'protocolo_criado', 'protocolo', prot.id, { numero, estado, setor: temDestino ? setor!.id : null, rota: p.rotaChave });
  return { protocoloId: prot.id, numero, novo: true, estado, textoCliente, setor: temDestino ? setor : null };
}

/** Situação de cada mensagem de um protocolo, separada por destinatário. */
export async function situacaoProtocolo(c: Executor, protocoloId: string) {
  const r = await c.query(
    `SELECT destinatario_tipo, finalidade, modo, status, tentativas, ultimo_erro FROM fila_saida WHERE protocolo_id=$1 ORDER BY criado`,
    [protocoloId],
  );
  return r.rows;
}

export async function assumirProtocolo(c: Executor, protocoloId: string, ator: string): Promise<void> {
  await c.query(
    `UPDATE protocolos SET estado='assumido', assumido_por=$2, assumido_em=now() WHERE id=$1 AND estado IN ('aberto','pendente_triagem')`,
    [protocoloId, ator],
  );
  await auditar(c, ator, 'protocolo_assumido', 'protocolo', protocoloId);
}

export async function resolverProtocolo(c: Executor, protocoloId: string, ator: string): Promise<void> {
  await c.query(`UPDATE protocolos SET estado='resolvido', resolvido_em=now() WHERE id=$1 AND estado <> 'resolvido'`, [protocoloId]);
  await auditar(c, ator, 'protocolo_resolvido', 'protocolo', protocoloId);
}

/** Protocolos não assumidos dentro do prazo: alerta de supervisão (uma vez). */
export async function verificarPrazos(c: Executor, op: Operacao): Promise<number> {
  const r = await c.query(
    `UPDATE protocolos SET alerta_prazo_em = now()
     WHERE estado IN ('aberto','pendente_triagem') AND alerta_prazo_em IS NULL
       AND criado < now() - ($1 * interval '1 minute') RETURNING id, numero`,
    [op.prazo_assumir_min],
  );
  for (const p of r.rows) {
    await alertar(c, 'prazo_assumir', 'critico', `Protocolo ${p.numero} não foi assumido no prazo de ${op.prazo_assumir_min} min.`, `protocolo:${p.id}`);
  }
  return r.rowCount ?? 0;
}
