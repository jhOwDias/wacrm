import type { Executor } from '../nucleo/db.ts';
import { hashCpf, mesmoTelefone, normalizarNome } from '../nucleo/texto.ts';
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
