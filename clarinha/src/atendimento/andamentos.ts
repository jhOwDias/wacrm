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
  | 'distribuicao'
  | 'citacao'
  | 'remessa'
  | 'prazo_decorrido'
  | 'despacho'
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
  ['distribuicao', /\bdistribuid[oa]\b|distribuicao (por sorteio|por dependencia|do processo)|processo distribuido/],
  ['citacao', /\bcitacao\b|\bcitad[oa]\b|expedicao de (carta|mandado) de citacao/],
  ['remessa', /\bremetid[oa]s?\b|\bremessa\b|recebid[oa]s? os autos|autos recebidos/],
  ['prazo_decorrido', /decorrido (o )?prazo|decurso de prazo/],
  ['despacho', /\bdespacho\b|mero expediente|proferido despacho/],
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
export const BLOQUEANTES = new Set<Categoria>(['sensivel', 'encerramento', 'emenda', 'cancelamento_reagendamento']);

export type Decisao =
  | { tipo: 'responder'; texto: string; andamentoId?: string; fonte?: string }
  | { tipo: 'agenda' }
  | { tipo: 'encaminhar'; motivo: string; proximoPasso: string; prioridade?: 'alta'; fase?: string };

export async function decidirAndamento(c: Executor, op: Operacao, processoId: string, ultimoInformado: string | null): Promise<Decisao> {
  const p = (await c.query('SELECT * FROM processos WHERE id=$1', [processoId])).rows[0];
  if (!p) return { tipo: 'encaminhar', motivo: 'Processo não encontrado na base sincronizada.', proximoPasso: 'Conferir o cadastro.' };
  if (p.automacao_suspensa || p.status !== 'ativo') {
    return {
      tipo: 'encaminhar',
      motivo: 'Processo com encerramento, arquivamento ou automação suspensa: revisão humana.',
      proximoPasso: 'Revisar o caso e falar com o cliente pelo WhatsApp do setor.',
      prioridade: 'alta',
      fase: await faseDoProcesso(c, processoId) ?? undefined,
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
    `SELECT fonte_registro, data_publicacao FROM andamentos WHERE processo_id=$1 ORDER BY data_publicacao DESC NULLS LAST, detectado_em DESC, id LIMIT 1`,
    [processoId],
  )).rows[0];
  if (!ult) return { tipo: 'responder', texto: M.andSemNovidade() };
  const atos = (await c.query(
    `SELECT id, categorias, texto FROM andamentos WHERE processo_id=$1 AND fonte_registro=$2 ORDER BY detectado_em DESC`,
    [processoId, ult.fonte_registro],
  )).rows as { id: string; categorias: Categoria[]; texto: string }[];
  const principal = atos[0];
  if (ultimoInformado && atos.some((a) => a.id === ultimoInformado)) {
    return { tipo: 'responder', texto: M.andSemNovidade(), andamentoId: principal.id, fonte: ult.fonte_registro };
  }
  const cats = new Set(atos.flatMap((a) => a.categorias));
  const dataTxt = ult.data_publicacao ? dataBr(ult.data_publicacao) : null;
  const r = (texto: string) => ({ tipo: 'responder' as const, texto, andamentoId: principal.id, fonte: ult.fonte_registro });
  const fase = faseDoRegistro(principal.texto, dataTxt) ?? undefined;
  const revisao = (motivo: string): Decisao => ({ tipo: 'encaminhar', motivo, proximoPasso: 'Explicar o andamento ao cliente pelo WhatsApp do setor.', prioridade: 'alta', fase });
  // Algo que o cliente precisa fazer, encerramento ou mudança de data: sempre com a equipe.
  for (const b of ['encerramento', 'emenda', 'cancelamento_reagendamento'] as Categoria[]) if (cats.has(b)) return revisao('Andamento com assunto que exige revisão humana.');
  if (cats.has('pedido_documento')) return { tipo: 'encaminhar', motivo: 'Andamento com pedido de documento em análise.', proximoPasso: 'Conferir o pedido de documento.' };
  if (cats.has('audiencia') || cats.has('pericia')) return { tipo: 'agenda' };
  // Registros do Astrea: tarefas "TÍTULO - Realizado" e publicações. Explica pelo título, sem repassar o texto.
  const exp = explicarRegistroAstrea(principal.texto);
  if (exp?.bloquear) return revisao(`Andamento com resultado, valores ou decisão final (${exp.titulo}): revisão humana.`);
  if (exp?.frase) return r(M.andMovimentacaoExplicada(dataTxt, exp.frase));
  if (cats.has('sensivel')) return revisao('Andamento com assunto que exige revisão humana.');
  if (cats.has('documento_apresentado')) return r(M.andDocumentoApresentado());
  if (cats.has('aguardando_juiz') && p.tipo === 'judicial') return r(M.andAguardandoJuiz());
  if (cats.has('admin_em_analise') && p.tipo === 'administrativo') return r(M.andAdministrativoEmAnalise());
  if (cats.has('distribuicao')) return r(M.andDistribuido());
  if (cats.has('citacao')) return r(M.andCitacao());
  if (cats.has('prazo_decorrido')) return r(M.andPrazoDecorrido());
  if (cats.has('despacho')) return r(M.andDespacho());
  if (cats.has('remessa')) return r(M.andRemessa());
  // Movimentação comum sem explicação específica: informa a data, sem interpretar, e oferece a equipe.
  return r(M.andMovimentacao(dataTxt));
}

/** Fase em linguagem simples, sem resultado, valores nem fundamentação: o cliente sabe onde o processo está. */
const FASES: [RegExp, string][] = [
  [/extin/i, 'o processo foi encerrado pelo juiz (extinção do processo)'],
  [/desist/i, 'houve desistência e o processo foi encerrado'],
  [/arquiv/i, 'o processo foi arquivado'],
  [/acordo|homolog/i, 'houve um entendimento entre as partes, e o juiz analisou esse entendimento'],
  [/alvar|\brpv\b|precat|pagamento|levantamento/i, 'o processo está na fase de pagamento'],
  [/c[aá]lculo|liquida/i, 'o processo está na fase de cálculos'],
  [/tr[aâ]nsito em julgado/i, 'a decisão do processo ficou definitiva (trânsito em julgado)'],
  [/ac[oó]rd[aã]o/i, 'o tribunal julgou o recurso (acórdão)'],
  [/senten/i, 'o juiz deu a decisão final do processo em primeira instância'],
  [/implanta|concess|deferi|indeferi/i, 'houve uma decisão sobre o benefício'],
];

export function faseDoRegistro(texto: string, dataTxt: string | null): string | null {
  const t = (texto ?? '').trim();
  const titulo = (t.match(/^(.{3,120}?)\s+-\s+(realizad[oa]|pendente|cumprid[oa]|conclu[ií]d[oa])\b/i)?.[1] ?? t.slice(0, 120));
  for (const [re, frase] of FASES) if (re.test(titulo)) return M.faseProcesso(frase, dataTxt);
  return null;
}

/** Fase pelo registro mais recente que a explique (encerramento, sentença, pagamento...). */
async function faseDoProcesso(c: Executor, processoId: string): Promise<string | null> {
  const rs = (await c.query(
    `SELECT texto, data_publicacao FROM andamentos WHERE processo_id=$1 ORDER BY data_publicacao DESC NULLS LAST, detectado_em DESC LIMIT 15`, [processoId],
  )).rows as { texto: string; data_publicacao: Date | string | null }[];
  for (const a of rs) {
    const f = faseDoRegistro(a.texto, a.data_publicacao ? dataBr(a.data_publicacao) : null);
    if (f) return f;
  }
  return null;
}

/** Títulos que trazem resultado, valores ou decisão final: a Clarinha não comenta. */
const TITULO_BLOQUEADO = /senten[cç]a|ac[oó]rd[aã]o|extin[cç]|extint|acordo|homolog|alvar[aá]|\brpv\b|precat[oó]rio|c[aá]lculo|pagamento|tr[aâ]nsito em julgado|levantamento|condena|procedente|improcedente|deferi|indeferi|concess[aã]o|implanta[cç]/i;

/** Glossário: título do Astrea → frase simples. A primeira regra que casar vale. */
const GLOSSARIO: [RegExp, string][] = [
  [/sobrestament|suspens[aã]o|suspens[oa]/i, 'o processo está suspenso, aguardando a decisão de outro processo ou de um tribunal superior'],
  [/contrarraz/i, 'o escritório apresentou resposta ao recurso da outra parte'],
  [/recurso especial|recurso extraordin/i, 'o processo está em fase de recurso em tribunal superior'],
  [/recurso|apela[cç][aã]o|agravo|embargos/i, 'houve uma etapa de recurso no processo'],
  [/impugna/i, 'o escritório apresentou uma impugnação, contestando um ponto do processo'],
  [/r[eé]plica|contesta[cç]|manifesta[cç]|peti[cç][aã]o|memoriais|quesitos/i, 'foi apresentada uma manifestação no processo'],
  [/decis[aã]o interlocut|decis[aã]o liminar|tutela/i, 'o juiz decidiu um ponto do processo, que ainda não é a decisão final'],
  [/2[°º]? ?grau|\btj\b|\btrf\b|\btrt\b|tribunal/i, 'o processo está no tribunal, em segunda instância'],
  [/conclus|despacho/i, 'o processo foi para análise do juiz'],
  [/distribu/i, 'o processo foi distribuído e está no começo da tramitação'],
  [/cita[cç]/i, 'a outra parte foi chamada para participar do processo'],
  [/intima[cç]|publica[cç]/i, 'houve uma comunicação oficial do tribunal no processo'],
  [/per[ií]cia|laudo/i, 'houve uma etapa da perícia no processo'],
  [/protocol|juntada/i, 'foi juntado um documento no processo'],
];

/**
 * Registros do Astrea são tarefas do escritório ("CONTRARRAZÕES - Realizado") ou publicações ("Publicação Processo: …").
 * Publicação: só diz que houve publicação (o conteúdo pode ter resultado). Tarefa: explica pelo título.
 * Texto livre (outra origem): null, e vale a classificação por categorias.
 */
export function explicarRegistroAstrea(texto: string): { titulo: string; bloquear: boolean; frase: string | null } | null {
  const t = (texto ?? '').trim();
  if (/^publica[cç][aã]o\b/i.test(t)) return { titulo: 'Publicação', bloquear: false, frase: 'houve uma publicação oficial no processo, e a equipe do escritório acompanha o que ela pede' };
  const m = t.match(/^(.{3,120}?)\s+-\s+(realizad[oa]|pendente|cumprid[oa]|conclu[ií]d[oa])\b/i) ?? t.match(/^([^a-z]{3,120}?)\s+-\s+/);
  if (!m) return null;
  const titulo = m[1].trim();
  if (TITULO_BLOQUEADO.test(titulo)) return { titulo, bloquear: true, frase: null };
  for (const [re, frase] of GLOSSARIO) if (re.test(titulo)) return { titulo, bloquear: false, frase };
  return { titulo, bloquear: false, frase: null };
}

function dataBr(d: Date | string): string {
  const s = typeof d === 'string' ? d.slice(0, 10) : d.toISOString().slice(0, 10);
  const [a, m, dia] = s.split('-');
  return `${dia}/${m}/${a}`;
}
