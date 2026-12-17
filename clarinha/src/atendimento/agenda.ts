import type { Executor } from '../nucleo/db.ts';
import type { Ambiente, Operacao } from '../nucleo/config.ts';
import { alertar, auditar, criarPendencia } from '../nucleo/registro.ts';
import { formatarCnj } from '../nucleo/texto.ts';
import { M } from './modelos.ts';
import { cancelarItensEvento, enfileirar } from './fila.ts';
import { destinoInternoValido, setorPorId } from './roteamento.ts';

export interface EventoFonte {
  origemId: string;
  processoId: string;
  tipo: 'audiencia' | 'pericia';
  status: 'agendado' | 'cancelado';
  dataHora: Date | null;
  fuso: string;
  modalidade: string | null;
  local: string | null;
  acesso: string | null;
  orientacoes: string | null;
  fonteRegistro: string;
  dataPublicacao: string | null;
  primeiraDisponibilidade: Date | null;
}

const CAMPOS_RELEVANTES = ['status', 'data_hora', 'modalidade', 'local', 'acesso', 'orientacoes'] as const;

export function formatarDataHora(d: Date, fuso: string, fusoEscritorio: string) {
  const data = new Intl.DateTimeFormat('pt-BR', { timeZone: fuso, day: '2-digit', month: '2-digit', year: 'numeric' }).format(d);
  let hora = new Intl.DateTimeFormat('pt-BR', { timeZone: fuso, hour: '2-digit', minute: '2-digit' }).format(d);
  if (fuso !== fusoEscritorio) hora += ` (horário de ${fuso === 'America/Sao_Paulo' ? 'Brasília' : fuso})`;
  return { data, hora };
}

function localTexto(ev: { modalidade: string | null; local: string | null; acesso: string | null }): string | null {
  if (ev.modalidade && /online|virtual|videoconfer/i.test(ev.modalidade)) {
    return ev.acesso ? `formato on-line, pelo acesso oficial ${ev.acesso}` : null;
  }
  if (ev.local) return ev.modalidade && /h[ií]brid/i.test(ev.modalidade) ? `${ev.local} (formato híbrido)` : ev.local;
  return null;
}

export interface ResultadoEvento {
  eventoId: string;
  acao: 'novo' | 'duplicado' | 'sem_mudanca' | 'alterado' | 'cancelado' | 'importacao_revisao' | 'vencido';
}

export async function processarEvento(
  c: Executor, amb: Ambiente, op: Operacao, f: EventoFonte, opts: { importacaoInicial?: boolean; agora?: Date } = {},
): Promise<ResultadoEvento> {
  const agora = opts.agora ?? new Date();
  const atual = (await c.query('SELECT * FROM eventos WHERE origem_id=$1', [f.origemId])).rows[0];
  const novo = {
    status: f.status, data_hora: f.dataHora, modalidade: f.modalidade, local: f.local, acesso: f.acesso, orientacoes: f.orientacoes,
  };

  if (!atual) {
    const dup = f.dataHora
      ? (await c.query(
          `SELECT id FROM eventos WHERE processo_id=$1 AND tipo=$2 AND data_hora=$3 AND status='agendado' AND duplicado_de IS NULL LIMIT 1`,
          [f.processoId, f.tipo, f.dataHora],
        )).rows[0]
      : null;
    const ins = (await c.query(
      `INSERT INTO eventos (processo_id, origem_id, tipo, status, data_hora, fuso, modalidade, local, acesso, orientacoes, fonte_registro,
         data_publicacao, primeira_disponibilidade, importacao_inicial, revisao_pendente, duplicado_de)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`,
      [f.processoId, f.origemId, f.tipo, f.status === 'cancelado' ? 'cancelado' : 'agendado', f.dataHora, f.fuso, f.modalidade, f.local,
       f.acesso, f.orientacoes, f.fonteRegistro, f.dataPublicacao, f.primeiraDisponibilidade, !!opts.importacaoInicial,
       !!opts.importacaoInicial && !!f.dataHora && f.dataHora > agora, dup?.id ?? null],
    )).rows[0];
    await c.query('INSERT INTO eventos_versoes (evento_id, versao, dados) VALUES ($1,1,$2)', [ins.id, JSON.stringify(novo)]);
    if (dup) return { eventoId: ins.id, acao: 'duplicado' };
    if (f.status === 'cancelado') return { eventoId: ins.id, acao: 'sem_mudanca' };
    if (opts.importacaoInicial) {
      // Primeira importação: nunca dispara o acervo. Futuros ficam separados para revisão.
      if (f.dataHora && f.dataHora > agora) {
        await criarPendencia(c, 'evento_importado_revisao', `Compromisso futuro importado na carga inicial (${f.tipo}). Revisar antes de avisar.`, `evento:${ins.id}`);
        return { eventoId: ins.id, acao: 'importacao_revisao' };
      }
      return { eventoId: ins.id, acao: 'sem_mudanca' };
    }
    if (f.dataHora && f.dataHora < agora) {
      await alertar(c, 'evento_vencido', 'aviso', `Compromisso detectado já vencido (${f.tipo}); nenhum aviso automático enviado.`, `evento:${ins.id}`);
      return { eventoId: ins.id, acao: 'vencido' };
    }
    await notificarEvento(c, amb, op, ins.id, 'novo', agora);
    return { eventoId: ins.id, acao: 'novo' };
  }

  const mudou = CAMPOS_RELEVANTES.some((k) => {
    const a = atual[k] instanceof Date ? atual[k].getTime() : atual[k];
    const b = (novo as Record<string, unknown>)[k] instanceof Date ? (novo as any)[k].getTime() : (novo as any)[k];
    return (a ?? null) !== (b ?? null) && !(k === 'status' && a === 'agendado' && b === 'agendado');
  }) || (atual.status !== (f.status === 'cancelado' ? 'cancelado' : 'agendado'));
  if (!mudou) return { eventoId: atual.id, acao: 'sem_mudanca' };

  const versao = atual.versao + 1;
  await c.query(
    `UPDATE eventos SET versao=$2, status=$3, data_hora=$4, modalidade=$5, local=$6, acesso=$7, orientacoes=$8, fonte_registro=$9,
       cliente_situacao = CASE WHEN $3='cancelado' THEN cliente_situacao ELSE 'pendente' END, confirmado_em=NULL, atualizado=now() WHERE id=$1`,
    [atual.id, versao, f.status === 'cancelado' ? 'cancelado' : 'agendado', f.dataHora, f.modalidade, f.local, f.acesso, f.orientacoes, f.fonteRegistro],
  );
  await c.query('INSERT INTO eventos_versoes (evento_id, versao, dados) VALUES ($1,$2,$3)', [atual.id, versao, JSON.stringify(novo)]);
  // Aviso antigo nunca sai depois de alteração.
  await cancelarItensEvento(c, atual.id, `evento alterado para a versão ${versao}`, versao);
  await auditar(c, 'sistema', f.status === 'cancelado' ? 'evento_cancelado' : 'evento_alterado', 'evento', atual.id, { versao });
  if (atual.revisao_pendente || atual.duplicado_de) return { eventoId: atual.id, acao: f.status === 'cancelado' ? 'cancelado' : 'alterado' };
  await notificarEvento(c, amb, op, atual.id, f.status === 'cancelado' ? 'cancelamento' : 'alteracao', agora, atual.cliente_situacao);
  return { eventoId: atual.id, acao: f.status === 'cancelado' ? 'cancelado' : 'alterado' };
}

async function notificarEvento(
  c: Executor, amb: Ambiente, op: Operacao, eventoId: string, natureza: 'novo' | 'alteracao' | 'cancelamento', agora: Date, situacaoAnterior?: string,
): Promise<void> {
  const ev = (await c.query('SELECT * FROM eventos WHERE id=$1', [eventoId])).rows[0];
  const proc = (await c.query('SELECT * FROM processos WHERE id=$1', [ev.processo_id])).rows[0];
  const setor = proc.setor_conflito ? null : await setorPorId(c, proc.setor_id);
  const ref = proc.numero ? formatarCnj(proc.numero) : `processo ${proc.id.slice(0, 8)}`;
  const nomeEv = ev.tipo === 'audiencia' ? 'Audiência' : 'Perícia';
  const local = localTexto(ev);
  const essencialFalta = natureza !== 'cancelamento' && (!ev.data_hora || !local);
  const proximo = ev.data_hora && new Date(ev.data_hora).getTime() - agora.getTime() < op.horas_evento_proximo * 3600_000;

  let situacaoCliente = 'nao_localizado';
  const clientes = (await c.query(
    `SELECT cl.id, cl.identidade_confirmada_em, cl.bloqueado,
            (SELECT array_agg(telefone_e164) FROM contatos ct WHERE ct.cliente_id=cl.id AND ct.verificado AND ct.ativo) AS tels
     FROM processo_clientes pc JOIN clientes cl ON cl.id=pc.cliente_id WHERE pc.processo_id=$1`,
    [proc.id],
  )).rows;
  const chave = `evento:${ev.id}`;

  if (proc.automacao_suspensa || proc.status !== 'ativo') {
    situacaoCliente = 'nao_enviado';
  } else if (essencialFalta) {
    situacaoCliente = 'nao_enviado';
  } else {
    for (const cl of clientes) {
      const tels: string[] = cl.tels ?? [];
      if (cl.bloqueado || tels.length !== 1) continue; // ausente ou duvidoso: não envia
      const tel = tels[0];
      const conversa = (await c.query(
        `INSERT INTO conversas (telefone_e164) VALUES ($1) ON CONFLICT (telefone_e164) DO UPDATE SET telefone_e164=EXCLUDED.telefone_e164 RETURNING id`,
        [tel],
      )).rows[0];
      if (natureza === 'cancelamento' && !['avisado', 'aguardando_confirmacao', 'confirmado'].includes(situacaoAnterior ?? '')) {
        situacaoCliente = 'nao_enviado';
        continue; // cliente nunca soube: nada a comunicar
      }
      if (cl.identidade_confirmada_em) {
        const { data, hora } = ev.data_hora ? formatarDataHora(new Date(ev.data_hora), ev.fuso, amb.fusoEscritorio) : { data: '', hora: '' };
        const texto =
          natureza === 'cancelamento' ? M.cancelamentoCompromisso(ev.tipo)
          : natureza === 'alteracao' ? M.alteracaoCompromisso(ev.tipo, data, hora, local!)
          : M.avisoCompromisso(ev.tipo, data, hora, local!, ev.orientacoes ?? undefined);
        const r = await enfileirar(c, amb, {
          finalidade: natureza === 'cancelamento' ? 'cancelamento_evento' : natureza === 'alteracao' ? 'alteracao_evento' : 'aviso_evento',
          destinatarioTipo: 'cliente', destinatario: tel, conversaId: conversa.id, eventoId: ev.id, eventoVersao: ev.versao,
          texto, chave, motivo: `${nomeEv} confirmada na fonte ${ev.fonte_registro}; identidade e contato verificados`,
        }, op);
        situacaoCliente = r.status === 'bloqueado' ? 'nao_enviado' : natureza === 'cancelamento' ? 'avisado' : 'aguardando_confirmacao';
      } else {
        // Sem identidade confirmada: só uma solicitação neutra, sem mencionar evento, saúde ou processo.
        await enfileirar(c, amb, {
          finalidade: 'confirmacao_neutra', destinatarioTipo: 'cliente', destinatario: tel, conversaId: conversa.id,
          eventoId: ev.id, eventoVersao: ev.versao, texto: M.confirmacaoNeutra(), chave, motivo: 'contato validado, identidade não confirmada',
        }, op);
        await c.query(
          `UPDATE conversas SET estado='verificando', cliente_id=NULL, dados = $2::jsonb, ultima_atividade=now() WHERE id=$1`,
          [conversa.id, JSON.stringify({ candidato: cl.id, usados: ['telefone'], pedido: 'nome', origem: 'evento' })],
        );
        situacaoCliente = 'confirmacao_identidade_pendente';
      }
    }
  }

  const providencia = essencialFalta
    ? 'Informação essencial ausente ou divergente: conferir e avisar o cliente'
    : situacaoCliente === 'nao_localizado' ? 'Contato do cliente ausente ou duvidoso: contatar por canal validado'
    : situacaoCliente === 'confirmacao_identidade_pendente' ? 'Confirmação de identidade pendente'
    : proximo ? 'Compromisso próximo: confirmar contato com o cliente'
    : natureza === 'cancelamento' ? 'Compromisso cancelado: aviso anterior suspenso'
    : 'Acompanhar confirmação do cliente';
  const quando = ev.data_hora ? (() => { const f = formatarDataHora(new Date(ev.data_hora), ev.fuso, amb.fusoEscritorio); return `${f.data} ${f.hora}`; })() : 'data não informada';
  const situacaoTxt: Record<string, string> = {
    aguardando_confirmacao: 'avisado, aguardando confirmação', avisado: 'avisado', nao_localizado: 'não localizado',
    nao_enviado: 'não avisado', confirmacao_identidade_pendente: 'aguardando confirmação de identidade',
  };
  const resumo = `${natureza === 'cancelamento' ? `${nomeEv} CANCELADA` : natureza === 'alteracao' ? `${nomeEv} ALTERADA` : nomeEv} • ${ref} • ${quando}, ${local ?? 'local/modalidade não informados'} • Fonte ${ev.fonte_registro} • Cliente ${situacaoTxt[situacaoCliente] ?? situacaoCliente} • Providência ${providencia}`;

  if (destinoInternoValido(setor, amb.numeroClarinha)) {
    await enfileirar(c, amb, {
      finalidade: 'resumo_evento_setor', destinatarioTipo: 'setor', destinatario: setor.whatsapp_e164, setorId: setor.id,
      eventoId: ev.id, eventoVersao: ev.versao, texto: resumo, chave, motivo: `aviso no dia da detecção (${natureza})`,
    }, op);
  } else {
    await criarPendencia(c, 'evento_sem_setor', `Sem setor confirmado para avisar: ${resumo}`, `evento:${ev.id}`, 'alta');
  }
  if (essencialFalta || proximo || situacaoCliente === 'nao_localizado') {
    await alertar(c, 'evento_atencao', 'critico', resumo, `evento:${ev.id}:v${ev.versao}`);
  }
  await c.query(
    `UPDATE eventos SET cliente_situacao=$2, aviso_enviado_em = coalesce(aviso_enviado_em, now()), atualizado=now() WHERE id=$1`,
    [ev.id, situacaoCliente === 'nao_localizado' && !clientes.length ? 'nao_localizado' : situacaoCliente],
  );
}

/** Depois que o cliente confirma a identidade, libera os avisos que esperavam por isso. */
export async function liberarAvisosPendentes(c: Executor, amb: Ambiente, op: Operacao, clienteId: string): Promise<number> {
  const evs = (await c.query(
    `SELECT e.id FROM eventos e JOIN processo_clientes pc ON pc.processo_id=e.processo_id
     WHERE pc.cliente_id=$1 AND e.cliente_situacao='confirmacao_identidade_pendente' AND e.status='agendado' AND e.data_hora > now()`,
    [clienteId],
  )).rows;
  for (const e of evs) await notificarEvento(c, amb, op, e.id, 'novo', new Date());
  return evs.length;
}

export async function registrarConfirmacaoRecebimento(c: Executor, clienteId: string): Promise<number> {
  const r = await c.query(
    `UPDATE eventos e SET cliente_situacao='confirmado', confirmado_em=now()
     FROM processo_clientes pc WHERE pc.processo_id=e.processo_id AND pc.cliente_id=$1 AND e.cliente_situacao='aguardando_confirmacao'`,
    [clienteId],
  );
  return r.rowCount ?? 0;
}

/** Avisos sem confirmação do cliente: alerta o setor para contato humano (entregue ≠ confirmado). */
export async function verificarConfirmacoes(c: Executor, amb: Ambiente, op: Operacao): Promise<number> {
  const evs = (await c.query(
    `SELECT e.*, p.setor_id, p.numero FROM eventos e JOIN processos p ON p.id=e.processo_id
     WHERE e.cliente_situacao='aguardando_confirmacao' AND e.status='agendado'
       AND e.aviso_enviado_em < now() - ($1 * interval '1 hour')`,
    [op.horas_sem_confirmacao],
  )).rows;
  for (const ev of evs) {
    await alertar(c, 'sem_confirmacao_cliente', 'aviso', `Cliente não confirmou o aviso de ${ev.tipo} (processo ${ev.numero ?? ''}).`, `evento:${ev.id}:v${ev.versao}`);
    const setor = await setorPorId(c, ev.setor_id);
    if (destinoInternoValido(setor, amb.numeroClarinha)) {
      await enfileirar(c, amb, {
        finalidade: 'sem_confirmacao_setor', destinatarioTipo: 'setor', destinatario: setor.whatsapp_e164, setorId: setor.id,
        eventoId: ev.id, eventoVersao: ev.versao, chave: `evento:${ev.id}`, motivo: 'monitoramento de confirmação',
        texto: `Sem confirmação do cliente • ${ev.tipo === 'audiencia' ? 'Audiência' : 'Perícia'} • ${ev.numero ? formatarCnj(ev.numero) : ''} • Providência Contato humano pelo WhatsApp do setor.`,
      }, op);
    }
  }
  return evs.length;
}

/** Resposta à pergunta do cliente sobre audiência/perícia do processo confirmado. */
export async function respostaAgenda(c: Executor, amb: Ambiente, processoId: string): Promise<string | null> {
  const evs = (await c.query(
    `SELECT * FROM eventos WHERE processo_id=$1 AND status='agendado' AND duplicado_de IS NULL AND NOT revisao_pendente AND data_hora > now()
     ORDER BY data_hora LIMIT 2`,
    [processoId],
  )).rows;
  if (!evs.length) return M.semCompromisso();
  const ev = evs[0];
  const local = localTexto(ev);
  if (!local) return null; // falta informação essencial: encaminhar
  const { data, hora } = formatarDataHora(new Date(ev.data_hora), ev.fuso, amb.fusoEscritorio);
  return M.avisoCompromisso(ev.tipo, data, hora, local, ev.orientacoes ?? undefined);
}
