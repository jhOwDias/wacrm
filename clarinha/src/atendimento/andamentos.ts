import type { Executor } from '../nucleo/db.ts';
import type { Operacao } from '../nucleo/config.ts';
import { normalizarNome } from '../nucleo/texto.ts';
import { M } from './modelos.ts';

export type Categoria =
  | 'sensivel'
  | 'encerramento'
  | 'documento_apresentado'
  | 'aguardando_juiz'
  | 'admin_em_analise'
  | 'audiencia'
  | 'pericia'
  | 'emenda'
  | 'pedido_documento'
  | 'cancelamento_reagendamento'
  | 'outro';

const REGRAS: [Categoria, RegExp][] = [
  ['sensivel', /senten[cç]a|acordo|homolog|resultado|pagamento|alvara|\brpv\b|precatorio|concedid|concessao|indeferi|deferi|implanta[cç]ao|\bbaixa\b|transito em julgado|encerrad|calculo|honorario|procedente|improcedente|valor|condena/],
  ['encerramento', /arquivad|arquivamento|extin[cç]ao|extint|desistencia/],
  ['emenda', /emenda a inicial|emend(a|ar|e|em)\b[^.]{0,40}\binicial/],
  ['pedido_documento', /(intime-se|intimem-se|intimar|intimada|intimado)[^.]*\b(parte autora|autor|autora|reclamante|requerente|segurad[oa])\b[^.]*\b(juntar|apresentar|trazer|anexar|juntada)\b/],
  ['cancelamento_reagendamento', /cancelad|redesignad|adiad|reagendad|retirad[ao] de pauta/],
  ['audiencia', /audiencia\b[^.]*(designad|marcad|agendad|redesignad)|(designad|marcad)[^.]*audiencia/],
  ['pericia', /pericia\b[^.]*(designad|marcad|agendad)|(designad|marcad|nomead)[^.]*(pericia|perito)/],
  ['aguardando_juiz', /\bconclus[oa]s?\b|concluso para (despacho|decisao|julgamento)|aguardando (despacho|decisao)/],
  ['admin_em_analise', /em analise|aguardando analise|requerimento em analise|exigencia cumprida/],
  ['documento_apresentado', /juntada de (peticao|manifestacao|documento)|peticao (juntada|protocolada)|protocolad[oa] (peticao|manifestacao)|manifestacao (da parte autora|do autor|do reclamante)/],
];

/** Uma publicação pode conter vários atos: examina o texto inteiro e devolve todas as categorias. */
export function classificarAtos(texto: string): Categoria[] {
  const t = normalizarNome(texto.replace(/[-]/g, ' ')).replace(/\s+/g, ' ');
  // normalizarNome tira pontuação; para a regra de "intime-se" usamos o texto sem acento mas com pontuação.
  const tp = texto.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const cats = new Set<Categoria>();
  for (const [cat, re] of REGRAS) if (re.test(tp) || re.test(t)) cats.add(cat);
  // Tarefa interna ("Verificar arquivamento") e desarquivamento não encerram o processo.
  if (cats.has('encerramento')) {
    const limpo = t.replace(/desarquiv\w*/g, ' ').replace(/verificar (o |se houve )?(arquivamento|arquivad\w*|extin\w*)/g, ' ');
    if (!/arquivad|arquivamento|extin[cç]ao|extint|desistencia/.test(limpo)) cats.delete('encerramento');
  }
  if (!cats.size) cats.add('outro');
  return [...cats];
}

/** Categorias que impedem resposta automática: prevalecem sobre qualquer outra. */
export const BLOQUEANTES = new Set<Categoria>(['sensivel', 'encerramento', 'emenda', 'cancelamento_reagendamento', 'outro']);

export type Decisao =
  | { tipo: 'responder'; texto: string; andamentoId?: string; fonte?: string }
  | { tipo: 'agenda' }
  | { tipo: 'encaminhar'; motivo: string; proximoPasso: string; prioridade?: 'alta' };

export async function decidirAndamento(c: Executor, op: Operacao, processoId: string, ultimoInformado: string | null): Promise<Decisao> {
  const p = (await c.query('SELECT * FROM processos WHERE id=$1', [processoId])).rows[0];
  if (!p) return { tipo: 'encaminhar', motivo: 'Processo não encontrado na base sincronizada.', proximoPasso: 'Conferir o cadastro.' };
  if (p.automacao_suspensa || p.status !== 'ativo') {
    return {
      tipo: 'encaminhar',
      motivo: 'Processo com encerramento, arquivamento ou automação suspensa: revisão humana.',
      proximoPasso: 'Revisar o caso e falar com o cliente pelo WhatsApp do setor.',
      prioridade: 'alta',
    };
  }
  const ultimaSync = (await c.query(
    `SELECT status FROM sincronizacoes ORDER BY iniciado DESC LIMIT 1`,
  )).rows[0];
  const desatualizada =
    !p.atualizado_fonte ||
    Date.now() - new Date(p.atualizado_fonte).getTime() > op.fonte_desatualizada_horas * 3600_000 ||
    (ultimaSync && ultimaSync.status === 'falha');
  if (desatualizada) {
    return {
      tipo: 'encaminhar',
      motivo: 'Fonte incompleta ou desatualizada para informar o andamento.',
      proximoPasso: 'Conferir o andamento no Astrea e retornar ao cliente.',
    };
  }
  const ult = (await c.query(
    `SELECT fonte_registro FROM andamentos WHERE processo_id=$1 ORDER BY detectado_em DESC, id LIMIT 1`,
    [processoId],
  )).rows[0];
  if (!ult) return { tipo: 'responder', texto: M.andSemNovidade() };
  const atos = (await c.query(
    `SELECT id, categorias FROM andamentos WHERE processo_id=$1 AND fonte_registro=$2 ORDER BY detectado_em DESC`,
    [processoId, ult.fonte_registro],
  )).rows as { id: string; categorias: Categoria[] }[];
  const principal = atos[0];
  if (ultimoInformado && atos.some((a) => a.id === ultimoInformado)) {
    return { tipo: 'responder', texto: M.andSemNovidade(), andamentoId: principal.id, fonte: ult.fonte_registro };
  }
  const cats = new Set(atos.flatMap((a) => a.categorias));
  for (const b of BLOQUEANTES) {
    if (cats.has(b)) {
      return {
        tipo: 'encaminhar',
        motivo: b === 'outro' ? 'Andamento que a Clarinha não sabe explicar com segurança.' : 'Andamento com assunto que exige revisão humana.',
        proximoPasso: 'Explicar o andamento ao cliente pelo WhatsApp do setor.',
        prioridade: b === 'outro' ? undefined : 'alta',
      };
    }
  }
  if (cats.has('pedido_documento')) return { tipo: 'encaminhar', motivo: 'Andamento com pedido de documento em análise.', proximoPasso: 'Conferir o pedido de documento.' };
  if (cats.has('audiencia') || cats.has('pericia')) return { tipo: 'agenda' };
  if (cats.has('documento_apresentado')) return { tipo: 'responder', texto: M.andDocumentoApresentado(), andamentoId: principal.id, fonte: ult.fonte_registro };
  if (cats.has('aguardando_juiz') && p.tipo === 'judicial') return { tipo: 'responder', texto: M.andAguardandoJuiz(), andamentoId: principal.id, fonte: ult.fonte_registro };
  if (cats.has('admin_em_analise') && p.tipo === 'administrativo') return { tipo: 'responder', texto: M.andAdministrativoEmAnalise(), andamentoId: principal.id, fonte: ult.fonte_registro };
  return { tipo: 'encaminhar', motivo: 'Andamento sem explicação aprovada.', proximoPasso: 'Explicar o andamento ao cliente.' };
}
