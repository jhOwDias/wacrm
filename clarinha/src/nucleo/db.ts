import pg from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export type Db = pg.Pool;
export type Executor = pg.Pool | pg.PoolClient;

export function criarPool(url: string): Db {
  const pool = new pg.Pool({ connectionString: url, max: 10 });
  // Erros de conexão ociosa não podem derrubar o processo nem vazar a URL nos logs.
  pool.on('error', (err) => console.error('[db] erro de conexão ociosa:', sanitizarErro(err)));
  return pool;
}

export async function transacao<T>(db: Db, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await db.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    c.release();
  }
}

const DIR_MIGRACOES = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'migrations');

export async function migrar(db: Db): Promise<string[]> {
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migracoes (arquivo text PRIMARY KEY, aplicado timestamptz NOT NULL DEFAULT now())`);
  const arquivos = (await readdir(DIR_MIGRACOES)).filter((f) => f.endsWith('.sql')).sort();
  const aplicadas: string[] = [];
  for (const arq of arquivos) {
    const ja = await db.query('SELECT 1 FROM schema_migracoes WHERE arquivo = $1', [arq]);
    if (ja.rowCount) continue;
    const sql = await readFile(path.join(DIR_MIGRACOES, arq), 'utf8');
    await transacao(db, async (c) => {
      await c.query(sql);
      await c.query('INSERT INTO schema_migracoes (arquivo) VALUES ($1)', [arq]);
    });
    aplicadas.push(arq);
  }
  return aplicadas;
}

/** Remove de mensagens de erro qualquer coisa parecida com URL com senha, token ou chave. */
export function sanitizarErro(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg
    .replace(/[a-z]+:\/\/[^\s@]+@/gi, '[url-oculta]@')
    .replace(/(bearer|token|secret|senha|password|apikey|api_key|key)([=:\s"]+)[^\s",]+/gi, '$1$2[oculto]')
    .slice(0, 300);
}
