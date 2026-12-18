import type { Executor } from '../nucleo/db.ts';
import type { Ambiente, Operacao } from '../nucleo/config.ts';
import { criarPendencia } from '../nucleo/registro.ts';
import { formatarCnj } from '../nucleo/texto.ts';
import { M } from './modelos.ts';
import { enfileirar } from './fila.ts';
import { destinoInternoValido, setorPorId } from './roteamento.ts';
import type { Categoria } from './andamentos.ts';

/** Documentos que a Clarinha sabe nomear. Nada fora desta lista é cobrado automaticamente. */
const DOCUMENTOS: [string, RegExp][] = [
  ['comprovante de residência atualizado', /comprovante de (residencia|endereco)/],
  ['documento de identidade com foto', /\b(rg|documento de identidade|carteira de identidade|documento oficial com foto)\b/],
  ['carteira de trabalho (CTPS)', /\b(ctps|carteira de trabalho)\b/],
  ['laudo médico', /laudos? medicos?/],
  ['atestado médico', /atestados? medicos?/],
  ['exames médicos', /exames? (medicos?|complementares)/],
  ['procuração atualizada', /procura[cç][aã]o/],
  ['declaração de hipossuficiência', /declara[cç][aã]o de hipossufici/],
  ['extrato do CNIS', /\bcnis\b/],
  ['certidão de nascimento', /certid[aã]o de nascimento/],
  ['certidão de casamento', /certid[aã]o de casamento/],
  ['comprovante de renda', /comprovantes? de renda/],
  ['contracheques', /(contracheques?|holerites?)/],
  ['PPP (Perfil Profissiográfico Previdenciário)', /\bppp\b|perfil profissiografico/],
  ['termo de rescisão (TRCT)', /\btrct\b|termo de rescis/],
];

export function documentosExigidos(texto: string): string[] {
  const t = texto.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  // Só vale quando o ato manda a PARTE (cliente) apresentar/juntar.
  const frases = t.split(/(?<=[.;])\s+/).filter((f) =>
    /(intime-se|intimem-se|intimar|intimad[ao])/.test(f) && /(parte autora|\bautor[a]?\b|reclamante|requerente|segurad[oa])/.test(f) && /(juntar|apresentar|trazer|anexar)/.test(f));
  const achados = new Set<string>();
  for (const f of frases) for (const [nome, re] of DOCUMENTOS) if (re.test(f)) achados.add(nome);
  return [...achados];
}

export interface ResultadoDocumento {
  acao: 'nenhuma' | 'humano' | 'revisao' | 'solicitado' | 'ja_recebido' | 'ja_solicitado' | 'pendente_identidade';
  documentos: string[];
}

/** Chamado para cada andamento novo já classificado. */
export async function tratarDocumentosDoAndamento(
  c: Executor, amb: Ambiente, op: Operacao,
  andamento: { id: string; processo_id: string; texto: string; categorias: Categoria[]; fonte_registro: string },
): Promise<ResultadoDocumento> {
  const cats = new Set(andamento.categorias);
  const relevante = cats.has('pedido_documento') || cats.has('emenda');
  if (!relevante) return { acao: 'nenhuma', documentos: [] };
  const proc = (await c.query('SELECT * FROM processos WHERE id=$1', [andamento.processo_id])).rows[0];
  const ref = proc.numero ? formatarCnj(proc.numero) : proc.id.slice(0, 8);
  if (cats.has('sensivel') || cats.has('encerramento')) {
    await criarPendencia(c, 'revisao_publicacao', `Registro ${andamento.fonte_registro} (${ref}) mistura pedido de documento com assunto sensível. Revisão humana.`, `andamento:${andamento.id}`, 'alta');
    return { acao: 'humano', documentos: [] };
  }
  const docs = documentosExigidos(andamento.texto);
  if (!docs.length) {
    // "Emenda à inicial" sozinha, ou pedido sem documento identificável: nunca cobra.
    await criarPendencia(c, 'revisao_publicacao', `Registro ${andamento.fonte_registro} (${ref}) pede providência sem documento explícito do cliente (ex.: emenda genérica). Revisar; prazo não calculado automaticamente.`, `andamento:${andamento.id}`, 'alta');
    return { acao: 'revisao', documentos: [] };
  }

  const setor = proc.setor_conflito ? null : await setorPorId(c, proc.setor_id);
  const cliente = (await c.query(
    `SELECT cl.id, cl.identidade_confirmada_em, cl.bloqueado,
       (SELECT array_agg(telefone_e164) FROM contatos ct WHERE ct.cliente_id=cl.id AND ct.verificado AND ct.ativo) tels
     FROM processo_clientes pc JOIN clientes cl ON cl.id=pc.cliente_id WHERE pc.processo_id=$1`, [proc.id],
  )).rows;
  const alvo = cliente.length === 1 && !cliente[0].bloqueado && cliente[0].identidade_confirmada_em && (cliente[0].tels ?? []).length === 1 ? cliente[0] : null;

  const resultadoGeral: ResultadoDocumento = { acao: 'solicitado', documentos: [] };
  for (const doc of docs) {
    const existente = (await c.query(
      `SELECT status FROM pedidos_documentos WHERE processo_id=$1 AND documento=$2 AND status IN ('solicitado','pendente','recebido','em_analise')
       ORDER BY criado DESC LIMIT 1`, [proc.id, doc],
    )).rows[0];
    if (existente && ['recebido', 'em_analise'].includes(existente.status)) {
      await criarPendencia(c, 'conferir_documento', `Novo pedido de "${doc}" em ${ref}, mas já houve recebimento. Conferir antes de cobrar de novo.`, `andamento:${andamento.id}:${doc}`);
      resultadoGeral.acao = 'ja_recebido';
      continue;
    }
    if (existente) { resultadoGeral.acao = 'ja_solicitado'; continue; }
    const status = alvo ? 'solicitado' : 'pendente';
    await c.query(
      `INSERT INTO pedidos_documentos (processo_id, andamento_id, documento, fonte_registro, status) VALUES ($1,$2,$3,$4,$5)`,
      [proc.id, andamento.id, doc, andamento.fonte_registro, status],
    );
    resultadoGeral.documentos.push(doc);
    if (alvo) {
      const conversa = (await c.query(
        `INSERT INTO conversas (telefone_e164) VALUES ($1) ON CONFLICT (telefone_e164) DO UPDATE SET telefone_e164=EXCLUDED.telefone_e164 RETURNING id`,
        [alvo.tels[0]],
      )).rows[0];
      await enfileirar(c, amb, {
        finalidade: 'pedido_documento', destinatarioTipo: 'cliente', destinatario: alvo.tels[0], conversaId: conversa.id,
        texto: M.pedidoDocumento(doc, op.canal_documentos || 'WhatsApp do setor que acompanha seu processo'),
        chave: `documento:${andamento.id}:${doc}`, motivo: `pedido explícito no registro ${andamento.fonte_registro}`,
      }, op);
    } else {
      resultadoGeral.acao = 'pendente_identidade';
    }
  }
  if (resultadoGeral.documentos.length && destinoInternoValido(setor, amb.numeroClarinha)) {
    await enfileirar(c, amb, {
      finalidade: 'resumo_documento_setor', destinatarioTipo: 'setor', destinatario: setor.whatsapp_e164, setorId: setor.id,
      chave: `documento:${andamento.id}`, motivo: 'pedido de documento detectado',
      texto: `Pedido de documento • ${ref} • Fonte ${andamento.fonte_registro} • Documentos: ${resultadoGeral.documentos.join('; ')} • Cliente ${alvo ? 'avisado' : 'não avisado (identidade ou contato pendente)'} • Providência Acompanhar recebimento; prazo a validar pela equipe.`,
    }, op);
  } else if (resultadoGeral.documentos.length) {
    await criarPendencia(c, 'documento_sem_setor', `Pedido de documento em ${ref} sem setor confirmado.`, `andamento:${andamento.id}`, 'alta');
  }
  return resultadoGeral;
}

/** Cliente enviou arquivo: registra, avisa o setor e bloqueia novas cobranças até a conferência. */
export async function registrarRecebimento(c: Executor, amb: Ambiente, op: Operacao, processoId: string, conversaId: string): Promise<number> {
  const r = await c.query(
    `UPDATE pedidos_documentos SET status='em_analise', atualizado=now()
     WHERE processo_id=$1 AND status IN ('solicitado','pendente') RETURNING documento`, [processoId],
  );
  const proc = (await c.query('SELECT * FROM processos WHERE id=$1', [processoId])).rows[0];
  const setor = await setorPorId(c, proc.setor_id);
  if (destinoInternoValido(setor, amb.numeroClarinha)) {
    await enfileirar(c, amb, {
      finalidade: 'recebimento_setor', destinatarioTipo: 'setor', destinatario: setor.whatsapp_e164, setorId: setor.id,
      chave: `recebimento:${conversaId}:${Date.now()}`, motivo: 'arquivo recebido do cliente',
      texto: `Arquivo recebido • ${proc.numero ? formatarCnj(proc.numero) : ''} • Pedidos em conferência: ${r.rows.map((x) => x.documento).join('; ') || 'nenhum pedido aberto'} • Providência Conferir validade e legibilidade.`,
    }, op);
  } else {
    await criarPendencia(c, 'conferir_documento', 'Arquivo recebido sem setor confirmado para conferência.', `processo:${processoId}`, 'alta');
  }
  return r.rowCount ?? 0;
}
