import { createHash, randomBytes } from 'node:crypto';
import type { Executor } from '../nucleo/db.ts';
import { auditar } from '../nucleo/registro.ts';

export type Papel = 'admin' | 'supervisor' | 'atendente';
export interface Usuario { id: string; email: string; nome: string; papel: Papel; setor_id: string | null }
export interface Sessao { usuario: Usuario; csrf: string }

const h = (s: string) => createHash('sha256').update(s).digest('hex');
export const DURACAO_SESSAO_MIN = 30;
export const DURACAO_INGRESSO_MIN = 5;

export async function criarUsuario(c: Executor, email: string, papel: Papel, nome = ''): Promise<string> {
  const r = await c.query(
    `INSERT INTO usuarios (email, nome, papel) VALUES (lower($1),$2,$3)
     ON CONFLICT (email) DO UPDATE SET papel=EXCLUDED.papel, ativo=true RETURNING id`, [email, nome, papel],
  );
  await auditar(c, 'sistema', 'usuario_criado', 'usuario', r.rows[0].id, { papel });
  return r.rows[0].id;
}

/** Ingresso descartável: uso único, expira em poucos minutos. Só o hash fica no banco. */
export async function criarIngresso(c: Executor, email: string): Promise<string> {
  const u = (await c.query('SELECT id FROM usuarios WHERE email=lower($1) AND ativo', [email])).rows[0];
  if (!u) throw new Error('Usuário não encontrado ou inativo.');
  const token = randomBytes(32).toString('base64url');
  await c.query(`INSERT INTO ingressos (token_hash, usuario_id, expira) VALUES ($1,$2, now() + ($3 * interval '1 minute'))`, [h(token), u.id, DURACAO_INGRESSO_MIN]);
  await auditar(c, 'sistema', 'ingresso_emitido', 'usuario', u.id);
  return token;
}

export async function trocarIngresso(c: Executor, token: string): Promise<{ cookie: string; csrf: string } | null> {
  const r = await c.query(
    `UPDATE ingressos SET usado_em=now() WHERE token_hash=$1 AND usado_em IS NULL AND expira > now() RETURNING usuario_id`, [h(token)],
  );
  if (!r.rowCount) return null;
  const id = randomBytes(32).toString('base64url');
  const csrf = randomBytes(24).toString('base64url');
  await c.query(
    `INSERT INTO sessoes (id_hash, usuario_id, csrf, expira) VALUES ($1,$2,$3, now() + ($4 * interval '1 minute'))`,
    [h(id), r.rows[0].usuario_id, csrf, DURACAO_SESSAO_MIN],
  );
  await auditar(c, 'sistema', 'sessao_aberta', 'usuario', r.rows[0].usuario_id);
  return { cookie: id, csrf };
}

export async function lerSessao(c: Executor, cookie: string | undefined): Promise<Sessao | null> {
  if (!cookie) return null;
  const r = await c.query(
    `UPDATE sessoes s SET expira = now() + ($2 * interval '1 minute')
     FROM usuarios u WHERE s.id_hash=$1 AND s.expira > now() AND u.id = s.usuario_id AND u.ativo
     RETURNING s.csrf, u.id, u.email, u.nome, u.papel, u.setor_id`, [h(cookie), DURACAO_SESSAO_MIN],
  );
  const x = r.rows[0];
  if (!x) return null;
  return { csrf: x.csrf, usuario: { id: x.id, email: x.email, nome: x.nome, papel: x.papel, setor_id: x.setor_id } };
}

export async function encerrarSessao(c: Executor, cookie: string): Promise<void> {
  await c.query('DELETE FROM sessoes WHERE id_hash=$1', [h(cookie)]);
}

const NIVEL: Record<Papel, number> = { atendente: 1, supervisor: 2, admin: 3 };
export const pode = (u: Usuario, minimo: Papel) => NIVEL[u.papel] >= NIVEL[minimo];
