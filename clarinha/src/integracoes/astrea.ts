/**
 * Cliente da API do Astrea, conforme https://docs.api.astrea.net.br/ (OpenAPI lida em 17/12/2026).
 *
 * - Autenticação: OAuth2 Device Authorization Grant (RFC 8628): POST /auth/device e POST /token,
 *   corpo application/x-www-form-urlencoded, escopos lawsuit:read historical:read calendar:read.
 * - access_token vale 600 s; refresh_token vale 30 dias e é ROTATIVO (cada renovação invalida o anterior).
 * - Recursos em /v1/api; listagens POST .../query com envelope { items, nextCursor }; cursor opaco,
 *   amarrado à query e válido por 900 s; 429 traz Retry-After.
 *
 * Tokens nunca vão para logs, código ou navegador: ficam só em memória e o refresh_token em
 * arquivo local cifrado (ver CofreTokens). Este módulo não é usado em Dry Run de demonstração
 * nem nos testes: lá a fonte é FonteFicticia.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';

export class ErroFonte extends Error {
  codigo: string;
  status: number;
  retryAfter: number | null;
  constructor(codigo: string, status: number, retryAfter: number | null = null) {
    super(`fonte respondeu ${status} ${codigo}`);
    this.codigo = codigo;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export interface Pagina<T> {
  items: T[];
  nextCursor?: string;
}

export interface ProcessoAstrea {
  id: string;
  lawsuitNumber?: string;
  caseType?: string;
  title?: string;
  court?: string;
  status?: 'ACTIVE' | 'INACTIVE';
  tags: { name?: string }[];
  customers: { name?: string }[];
  lawsuitType?: { name?: string };
  lastMovementDate?: string;
  fileReference?: string;
}

export interface AndamentoAstrea {
  id: string;
  caseId?: string;
  description?: string;
  date?: string;
  type?: string;
  childs?: { id: string; type?: string }[];
}

export interface CompromissoAstrea {
  id: string;
  activityType?: 'TASK' | 'HEARING' | 'DEADLINE' | 'EVENT';
  title?: string;
  allDay?: boolean;
  dateStart?: string;
  timeStart?: string;
  status?: 'IN_PROGRESS' | 'DONE' | 'CANCELED';
  caseId?: string;
  address?: string;
  addressType?: string;
  courthouse?: string;
  courthouseRoom?: string;
  notes?: string;
  createdDate?: string;
}

/** Fonte abstrata: Astrea real ou fictícia. */
export interface Fonte {
  paginaProcessos(filtros: Record<string, unknown>, cursor?: string): Promise<Pagina<ProcessoAstrea>>;
  paginaAndamentos(caseId: string, filtros: Record<string, unknown>, cursor?: string): Promise<Pagina<AndamentoAstrea>>;
  andamentoCompleto?(caseId: string, id: string): Promise<AndamentoAstrea>;
  paginaCompromissos(filtros: Record<string, unknown>, cursor?: string): Promise<Pagina<CompromissoAstrea>>;
  compromissoCompleto?(id: string): Promise<CompromissoAstrea>;
}

export interface ConfigAstrea {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
}

export const ESCOPOS = 'lawsuit:read historical:read calendar:read';

/** Armazena o refresh_token cifrado (AES-256-GCM) com chave derivada do .env local. */
export class CofreTokens {
  private arquivo: string;
  private chave: Buffer;
  constructor(dir: string, segredo: string) {
    this.arquivo = path.join(dir, 'astrea-refresh.bin');
    this.chave = createHash('sha256').update('clarinha-astrea|' + segredo).digest();
  }
  async salvar(refresh: string): Promise<void> {
    await mkdir(path.dirname(this.arquivo), { recursive: true });
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.chave, iv);
    const enc = Buffer.concat([c.update(refresh, 'utf8'), c.final()]);
    await writeFile(this.arquivo, Buffer.concat([iv, c.getAuthTag(), enc]), { mode: 0o600 });
  }
  async ler(): Promise<string | null> {
    try {
      const b = await readFile(this.arquivo);
      const d = createDecipheriv('aes-256-gcm', this.chave, b.subarray(0, 12));
      d.setAuthTag(b.subarray(12, 28));
      return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
    } catch {
      return null;
    }
  }
}

export class ClienteAstrea implements Fonte {
  private cfg: ConfigAstrea;
  private cofre: CofreTokens;
  private access: { token: string; expira: number } | null = null;

  constructor(cfg: ConfigAstrea, cofre: CofreTokens) {
    this.cfg = cfg;
    this.cofre = cofre;
  }

  private form(dados: Record<string, string>) {
    return { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(dados).toString() };
  }

  /** Passo 1: pede device_code. A pessoa autoriza no navegador pela verification_uri_complete. */
  async iniciarAutorizacao(): Promise<{ device_code: string; user_code: string; verification_uri_complete: string; expires_in: number; interval: number }> {
    const r = await fetch(`${this.cfg.baseUrl}/auth/device`, this.form({ client_id: this.cfg.clientId, client_secret: this.cfg.clientSecret, scope: ESCOPOS }));
    if (!r.ok) throw new ErroFonte('DEVICE_FALHOU', r.status);
    return (await r.json()) as any;
  }

  /** Passo 2: polling do token, respeitando interval e slow_down. */
  async aguardarAutorizacao(deviceCode: string, intervalo: number, expiraEm: number, dormir = (ms: number) => new Promise((r) => setTimeout(r, ms))): Promise<void> {
    const limite = Date.now() + expiraEm * 1000;
    let espera = intervalo;
    while (Date.now() < limite) {
      await dormir(espera * 1000);
      const r = await fetch(`${this.cfg.baseUrl}/token`, this.form({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id: this.cfg.clientId, client_secret: this.cfg.clientSecret, device_code: deviceCode,
      }));
      const j = (await r.json().catch(() => ({}))) as Record<string, any>;
      if (r.ok && j.access_token) {
        await this.guardar(j);
        return;
      }
      if (j.error === 'authorization_pending') continue;
      if (j.error === 'slow_down') { espera += 5; continue; }
      throw new ErroFonte(String(j.error ?? 'TOKEN_FALHOU'), r.status);
    }
    throw new ErroFonte('expired_token', 400);
  }

  private async guardar(j: Record<string, any>) {
    this.access = { token: j.access_token, expira: Date.now() + (Number(j.expires_in) - 30) * 1000 };
    if (j.refresh_token) await this.cofre.salvar(j.refresh_token);
  }

  private async token(): Promise<string> {
    if (this.access && this.access.expira > Date.now()) return this.access.token;
    const refresh = await this.cofre.ler();
    if (!refresh) throw new ErroFonte('SEM_AUTORIZACAO', 401);
    const r = await fetch(`${this.cfg.baseUrl}/token`, this.form({
      grant_type: 'refresh_token', client_id: this.cfg.clientId, client_secret: this.cfg.clientSecret, refresh_token: refresh,
    }));
    const j = (await r.json().catch(() => ({}))) as Record<string, any>;
    if (!r.ok || !j.access_token) throw new ErroFonte('REFRESH_FALHOU', r.status);
    await this.guardar(j);
    return this.access!.token;
  }

  private async chamar<T>(metodo: 'GET' | 'POST', rota: string, corpo?: unknown): Promise<T> {
    const r = await fetch(`${this.cfg.baseUrl}/v1${rota}`, {
      method: metodo,
      headers: { authorization: `Bearer ${await this.token()}`, 'content-type': 'application/json' },
      body: corpo === undefined ? undefined : JSON.stringify(corpo),
      signal: AbortSignal.timeout(30000),
    });
    if (r.ok) return (await r.json()) as T;
    const j = (await r.json().catch(() => ({}))) as { code?: string };
    if (r.status === 401) this.access = null;
    throw new ErroFonte(j.code ?? 'HTTP_' + r.status, r.status, r.headers.get('retry-after') ? Number(r.headers.get('retry-after')) : null);
  }

  paginaProcessos(filtros: Record<string, unknown>, cursor?: string) {
    return this.chamar<Pagina<ProcessoAstrea>>('POST', '/api/lawsuits/query', cursor ? { ...filtros, cursor } : filtros);
  }
  paginaAndamentos(caseId: string, filtros: Record<string, unknown>, cursor?: string) {
    return this.chamar<Pagina<AndamentoAstrea>>('POST', `/api/lawsuits/${encodeURIComponent(caseId)}/historicals/query`, cursor ? { ...filtros, cursor } : filtros);
  }
  andamentoCompleto(caseId: string, id: string) {
    return this.chamar<AndamentoAstrea>('GET', `/api/lawsuits/${encodeURIComponent(caseId)}/historicals/${encodeURIComponent(id)}`);
  }
  paginaCompromissos(filtros: Record<string, unknown>, cursor?: string) {
    return this.chamar<Pagina<CompromissoAstrea>>('POST', '/api/calendar-activities/query', cursor ? { ...filtros, cursor } : filtros);
  }
  compromissoCompleto(id: string) {
    return this.chamar<CompromissoAstrea>('GET', `/api/calendar-activities/${encodeURIComponent(id)}`);
  }
}
