import type { Executor } from './db.ts';

export async function auditar(
  db: Executor,
  ator: string,
  acao: string,
  entidade: string | null = null,
  entidadeId: string | null = null,
  detalhes: Record<string, unknown> = {},
): Promise<void> {
  await db.query(
    'INSERT INTO auditoria (ator, acao, entidade, entidade_id, detalhes) VALUES ($1,$2,$3,$4,$5)',
    [ator, acao, entidade, entidadeId, JSON.stringify(detalhes)],
  );
}

export async function alertar(
  db: Executor,
  tipo: string,
  severidade: 'info' | 'aviso' | 'critico',
  mensagem: string,
  referencia: string | null = null,
): Promise<void> {
  // Evita alertas idênticos em aberto.
  await db.query(
    `INSERT INTO alertas (tipo, severidade, mensagem, referencia)
     SELECT $1,$2,$3,$4 WHERE NOT EXISTS (
       SELECT 1 FROM alertas WHERE tipo=$1 AND coalesce(referencia,'')=coalesce($4,'') AND resolvido_em IS NULL)`,
    [tipo, severidade, mensagem, referencia],
  );
}

export async function criarPendencia(
  db: Executor,
  tipo: string,
  descricao: string,
  referencia: string | null,
  prioridade: 'normal' | 'alta' = 'normal',
): Promise<void> {
  await db.query(
    `INSERT INTO pendencias (tipo, prioridade, descricao, referencia)
     SELECT $1,$2,$3,$4 WHERE NOT EXISTS (
       SELECT 1 FROM pendencias WHERE tipo=$1 AND coalesce(referencia,'')=coalesce($4,'') AND status='aberta')`,
    [tipo, prioridade, descricao, referencia],
  );
}
