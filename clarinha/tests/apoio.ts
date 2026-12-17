/**
 * Apoio aos testes de aceite: banco PostgreSQL local descartável, dados fictícios e
 * REDE EXTERNA BLOQUEADA (fetch e sockets fora do loopback lançam erro e são contados).
 */
import net from 'node:net';
import pg from 'pg';
import { criarPool, migrar, type Db } from '../src/nucleo/db.ts';
import { lerAmbiente, type Ambiente } from '../src/nucleo/config.ts';
import { semearFicticio } from '../src/integracoes/ficticio.ts';
import { receberMensagem, type ResultadoAtendimento } from '../src/atendimento/conversa.ts';

export const rede = { tentativasExternas: 0 };

globalThis.fetch = (async (u: unknown) => {
  rede.tentativasExternas++;
  throw new Error(`rede externa bloqueada nos testes: ${String(u).slice(0, 40)}`);
}) as typeof fetch;

const conectarOriginal = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
  const o = args[0];
  const host = typeof o === 'object' && o !== null ? o.host ?? (o.path ? 'unix' : 'localhost') : typeof args[1] === 'string' ? args[1] : typeof o === 'string' ? 'unix' : 'localhost';
  if (!['127.0.0.1', 'localhost', '::1', 'unix'].includes(host)) {
    rede.tentativasExternas++;
    throw new Error('conexão externa bloqueada nos testes: ' + host);
  }
  return (conectarOriginal as any).apply(this, args);
} as any;

export const URL_TESTE = process.env.CLARINHA_TEST_DATABASE_URL || 'postgres://postgres@127.0.0.1:5544/clarinha_test';

export function ambienteTeste(extra: Record<string, string> = {}): Ambiente {
  return lerAmbiente({
    DATABASE_URL: URL_TESTE,
    CLARINHA_PIMENTA_CPF: 'pimenta-de-teste-com-mais-de-32-caracteres-ok',
    CLARINHA_DIR_CHAVE_ASSINADOR: '/tmp/clarinha-teste-chave',
    ...extra,
  });
}

/** Zera o banco de teste, aplica migrações e carrega a massa fictícia. */
export async function bancoNovo(amb: Ambiente = ambienteTeste()): Promise<Db> {
  const admin = new pg.Client({ connectionString: URL_TESTE });
  await admin.connect();
  await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await admin.end();
  const db = criarPool(URL_TESTE);
  await migrar(db);
  await semearFicticio(db, amb);
  return db;
}

let seq = 0;
export async function falar(db: Db, amb: Ambiente, telefone: string, ...textos: string[]): Promise<ResultadoAtendimento[]> {
  const out: ResultadoAtendimento[] = [];
  for (const t of textos) out.push(await receberMensagem(db, amb, { telefone, texto: t, provedorId: `teste-${Date.now()}-${seq++}` }));
  return out;
}

export const todas = (rs: ResultadoAtendimento[]) => rs.flatMap((r) => r.respostas).join('\n');

export async function confirmarIdentidade(db: Db, nome: string) {
  await db.query(`UPDATE clientes SET identidade_confirmada_em=now() WHERE nome=$1`, [nome]);
}

export async function processoDe(db: Db, nome: string): Promise<string> {
  return (await db.query(
    `SELECT pc.processo_id FROM processo_clientes pc JOIN clientes c ON c.id=pc.cliente_id WHERE c.nome=$1 AND c.origem='astrea' LIMIT 1`, [nome],
  )).rows[0].processo_id;
}

export async function fila(db: Db, where = 'true', params: unknown[] = []) {
  return (await db.query(`SELECT * FROM fila_saida WHERE ${where} ORDER BY criado`, params)).rows;
}
