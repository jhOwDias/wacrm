import type { Executor } from '../nucleo/db.ts';
import { apenasDigitos, hashCpf, mesmoTelefone, normalizarNome, numeroCnj } from '../nucleo/texto.ts';
import type { Identificador } from './classificador.ts';

export type EstadoBusca = 'unico' | 'nenhum' | 'ambiguo' | 'indisponivel' | 'sincronizacao_incompleta';

export interface ResultadoBusca {
  estado: EstadoBusca;
  clienteId?: string;
  processoId?: string;
  campo: string;
}

/**
 * Situação da base: diferencia "não achei" de "não tenho base confiável".
 * Sem nenhuma sincronização concluída, ou com a inicial em andamento, nenhuma
 * conclusão sobre existência de processo é tirada.
 */
export async function estadoDaBase(c: Executor): Promise<'ok' | 'indisponivel' | 'sincronizacao_incompleta'> {
  const ok = (await c.query(`SELECT 1 FROM sincronizacoes WHERE status='concluida' LIMIT 1`)).rowCount;
  const local = (await c.query(`SELECT 1 FROM clientes LIMIT 1`)).rowCount;
  if (ok) return 'ok';
  const executando = (await c.query(`SELECT 1 FROM sincronizacoes WHERE status IN ('executando','interrompida') LIMIT 1`)).rowCount;
  if (executando) return 'sincronizacao_incompleta';
  return local ? 'ok' : 'indisponivel';
}

const CAMPO: Record<Identificador['tipo'], string> = {
  cpf: 'CPF', processo: 'número do processo', referencia_admin: 'referência administrativa', nome: 'nome completo',
};

export async function buscar(c: Executor, pimenta: string, id: Identificador): Promise<ResultadoBusca> {
  const campo = CAMPO[id.tipo];
  const base = await estadoDaBase(c);
  if (base !== 'ok') return { estado: base, campo };
  let linhas: { cliente_id: string; processo_id?: string }[] = [];
  if (id.tipo === 'cpf') {
    linhas = (await c.query('SELECT id AS cliente_id FROM clientes WHERE cpf_hash=$1', [hashCpf(id.valor, pimenta)])).rows;
  } else if (id.tipo === 'nome') {
    // Só coincidência exata do nome normalizado. Aproximação nunca identifica.
    linhas = (await c.query('SELECT id AS cliente_id FROM clientes WHERE nome_normalizado=$1', [normalizarNome(id.valor)])).rows;
  } else {
    const col = id.tipo === 'processo' ? 'p.numero = $1' : '$1 = ANY(p.referencias_admin)';
    linhas = (await c.query(
      `SELECT pc.cliente_id, p.id AS processo_id FROM processos p JOIN processo_clientes pc ON pc.processo_id=p.id WHERE ${col}`,
      [id.valor],
    )).rows;
  }
  const clientes = [...new Set(linhas.map((l) => l.cliente_id))];
  if (!clientes.length) return { estado: 'nenhum', campo };
  if (clientes.length > 1) return { estado: 'ambiguo', campo };
  return { estado: 'unico', clienteId: clientes[0], processoId: linhas[0].processo_id, campo };
}

export async function telefoneConfere(c: Executor, clienteId: string, telefone: string): Promise<'confere' | 'diverge' | 'sem_telefone'> {
  const tels = (await c.query(
    'SELECT telefone_e164 FROM contatos WHERE cliente_id=$1 AND verificado AND ativo', [clienteId],
  )).rows.map((r: { telefone_e164: string }) => r.telefone_e164);
  if (!tels.length) return 'sem_telefone';
  return tels.some((t: string) => mesmoTelefone(t, telefone)) ? 'confere' : 'diverge';
}

/** Próxima informação independente, ainda não usada, para confirmar a identidade. */
export async function proximaVerificacao(c: Executor, clienteId: string, usados: string[]): Promise<'nome' | 'cpf' | null> {
  const cl = (await c.query('SELECT cpf_hash FROM clientes WHERE id=$1', [clienteId])).rows[0];
  if (!usados.includes('nome')) return 'nome';
  if (!usados.includes('cpf') && cl?.cpf_hash) return 'cpf';
  return null;
}

export async function conferirResposta(c: Executor, pimenta: string, clienteId: string, pedido: 'nome' | 'cpf', resposta: string): Promise<boolean> {
  const cl = (await c.query('SELECT nome_normalizado, cpf_hash FROM clientes WHERE id=$1', [clienteId])).rows[0];
  if (!cl) return false;
  if (pedido === 'nome') return normalizarNome(resposta.replace(/^(meu nome (completo )?(e|é)|me chamo|sou)\s+/i, '')) === cl.nome_normalizado;
  return !!cl.cpf_hash && hashCpf(resposta, pimenta) === cl.cpf_hash;
}

/**
 * CPF conferido pelo CRM (o Astrea não guarda CPF). Exige as três coisas:
 * o CPF informado é o do contato do CRM ligado a ESTE celular, e o nome desse contato é o
 * mesmo nome do cliente no Astrea. Sem isso, alguém com o próprio CPF no CRM poderia
 * se passar por outro cliente só sabendo o nome dele.
 */
export async function conferirCpfPeloCrm(
  c: Executor, clienteId: string, resposta: string, contato: { nome: string | null; cpf: string | null } | null,
): Promise<boolean> {
  if (!contato?.cpf || !contato.nome) return false;
  const cpf = apenasDigitos(resposta);
  if (cpf.length !== 11 || cpf !== contato.cpf) return false;
  const cl = (await c.query('SELECT nome_normalizado FROM clientes WHERE id=$1', [clienteId])).rows[0];
  return !!cl && normalizarNome(contato.nome) === cl.nome_normalizado;
}

/** Depois da conferência pelo CRM: guarda o hash do CPF e o celular como contato verificado. */
export async function salvarVinculoCrm(c: Executor, pimenta: string, clienteId: string, telefone: string, cpf: string | null): Promise<void> {
  if (cpf) {
    await c.query(`UPDATE clientes SET cpf_hash=coalesce(cpf_hash,$2), cpf_final=coalesce(cpf_final,$3) WHERE id=$1`, [clienteId, hashCpf(cpf, pimenta), cpf.slice(-2)]);
  }
  await c.query(
    `INSERT INTO contatos (cliente_id, telefone_e164, origem, verificado, revisado_por) VALUES ($1,$2,'crm_conferido',true,'clarinha')
     ON CONFLICT (cliente_id, telefone_e164) DO UPDATE SET verificado=true, ativo=true`,
    [clienteId, telefone],
  );
}

/**
 * CPF informado por quem está sem celular vinculado. Referências possíveis, nesta ordem:
 * o CPF do cadastro (quando houver) ou o CPF do contato do CRM deste celular, desde que o nome
 * desse contato seja o mesmo do cliente no Astrea. Sem referência, o CPF não serve para conferir.
 */
export async function conferirCpf(
  c: Executor, pimenta: string, clienteId: string, resposta: string, contato: { nome: string | null; cpf: string | null } | null,
): Promise<{ resultado: 'confere' | 'diverge' | 'sem_referencia'; fonte?: 'astrea' | 'crm' }> {
  const cl = (await c.query('SELECT nome_normalizado, cpf_hash FROM clientes WHERE id=$1', [clienteId])).rows[0];
  if (!cl) return { resultado: 'sem_referencia' };
  // O CPF informado é o do contato do CRM deste celular, mas esse contato é outra pessoa: não serve para este cliente.
  if (contato?.cpf && contato.nome && apenasDigitos(resposta) === contato.cpf && normalizarNome(contato.nome) !== cl.nome_normalizado) {
    return { resultado: 'diverge', fonte: 'crm' };
  }
  if (cl.cpf_hash) return { resultado: hashCpf(resposta, pimenta) === cl.cpf_hash ? 'confere' : 'diverge', fonte: 'astrea' };
  if (contato?.cpf && contato.nome && normalizarNome(contato.nome) === cl.nome_normalizado) {
    return { resultado: (await conferirCpfPeloCrm(c, clienteId, resposta, contato)) ? 'confere' : 'diverge', fonte: 'crm' };
  }
  return { resultado: 'sem_referencia' };
}

/** Número do processo (ou referência administrativa) citado no texto, se for de um processo deste cliente. */
export async function processoDoCliente(c: Executor, clienteId: string, texto: string): Promise<string | null> {
  const cnj = numeroCnj(texto);
  const d = apenasDigitos(texto);
  const r = (await c.query(
    `SELECT p.id FROM processos p JOIN processo_clientes pc ON pc.processo_id=p.id
     WHERE pc.cliente_id=$1 AND (p.numero=$2 OR $3 = ANY(p.referencias_admin))`,
    [clienteId, cnj ?? '-', d || '-'],
  )).rows;
  return r.length === 1 ? r[0].id : null;
}

/**
 * Equipe do caso, sem perguntar ao cliente: setor definido no processo (etiquetas do Astrea) ou,
 * sem ele, pela área do processo (tipo, classe, assunto, etiquetas e a Justiça do número CNJ).
 * Vários processos com áreas diferentes: null (aí a Clarinha pergunta).
 */
export async function rotaDoCaso(c: Executor, clienteId: string, processoId?: string | null): Promise<{ setorId: string | null; rota: string | null } | null> {
  const ps = (await c.query(
    `SELECT p.numero, p.tipo, p.classe, p.assunto, p.etiquetas, p.setor_id, p.setor_conflito FROM processos p
     JOIN processo_clientes pc ON pc.processo_id=p.id WHERE pc.cliente_id=$1 AND ($2::uuid IS NULL OR p.id=$2)`,
    [clienteId, processoId ?? null],
  )).rows;
  const rotas = new Set<string>();
  for (const p of ps) {
    if (p.setor_id && !p.setor_conflito) { rotas.add(`setor:${p.setor_id}`); continue; }
    const r = areaDoProcesso(p);
    if (!r) return null;
    rotas.add(`rota:${r}`);
  }
  if (rotas.size !== 1) return null;
  const [k, v] = [...rotas][0].split(/:(.*)/s);
  return k === 'setor' ? { setorId: v, rota: null } : { setorId: null, rota: v };
}

/** Área pelo conteúdo do processo. Justiça no CNJ (NNNNNNN-DD.AAAA.J.TR.OOOO): 5 = Trabalho, 4 = Federal. */
export function areaDoProcesso(p: { numero?: string | null; tipo?: string; classe?: string; assunto?: string; etiquetas?: string[] }): string | null {
  if (p.tipo === 'administrativo') return 'previdenciario_administrativo';
  const t = normalizarNome([p.classe, p.assunto, ...(p.etiquetas ?? [])].join(' '));
  const j = p.numero && p.numero.length === 20 ? p.numero[13] : null;
  if (/\btrabalh|reclamac/.test(t) || j === '5') return 'trabalhista';
  if (/previdenci|aposentad|beneficio|auxilio|\bbpc\b|\bloas\b|\binss\b|acidentari|salario maternidade|pensao por morte/.test(t) || j === '4') return 'previdenciario_judicial';
  if (j === '8') return 'civel';
  return null;
}
