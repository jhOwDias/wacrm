import type { Executor } from './db.ts';

/**
 * Retenção mínima: conversas e textos não ficam para sempre. Os prazos são configuráveis
 * (retencao_dias_mensagens) e a política final é decisão do escritório.
 */
export async function aplicarRetencao(c: Executor, diasMensagens: number): Promise<Record<string, number>> {
  const n = async (sql: string, p: unknown[] = []) => (await c.query(sql, p)).rowCount ?? 0;
  return {
    mensagens: await n(`DELETE FROM mensagens WHERE criado < now() - ($1::int * interval '1 day')`, [diasMensagens]),
    previas: await n(`DELETE FROM fila_saida WHERE modo='dry_run' AND criado < now() - interval '30 days'`),
    webhooks: await n(`DELETE FROM webhook_recebidos WHERE recebido < now() - interval '30 days'`),
    sessoes: await n(`DELETE FROM sessoes WHERE expira < now()`),
    ingressos: await n(`DELETE FROM ingressos WHERE expira < now() - interval '1 day'`),
  };
}
