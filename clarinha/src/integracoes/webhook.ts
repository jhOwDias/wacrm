import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, writeFile, rename, readFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Chave de sessão ROTATIVA compartilhada só com o assinador isolado (rede interna).
 * Gerada em memória no início do serviço, trocada periodicamente, nunca gravada no
 * cadastro do webhook do provedor nem no banco.
 */
export class ChaveSessao {
  private atual: Buffer = randomBytes(32);
  private anterior: Buffer | null = null;
  private dir: string | null;
  constructor(dir: string | null) {
    this.dir = dir;
  }
  async publicar(): Promise<void> {
    if (!this.dir) return;
    await mkdir(this.dir, { recursive: true });
    const tmp = path.join(this.dir, '.chave.tmp');
    await writeFile(tmp, this.atual.toString('hex'), { mode: 0o600 });
    await rename(tmp, path.join(this.dir, 'chave'));
  }
  async rotacionar(): Promise<void> {
    this.anterior = this.atual;
    this.atual = randomBytes(32);
    await this.publicar();
  }
  chaves(): Buffer[] {
    return this.anterior ? [this.atual, this.anterior] : [this.atual];
  }
}

export function assinar(chave: Buffer, ts: string, corpo: Buffer): string {
  return createHmac('sha256', chave).update(ts).update('.').update(corpo).digest('hex');
}

export async function lerChavePublicada(dir: string): Promise<Buffer> {
  return Buffer.from((await readFile(path.join(dir, 'chave'), 'utf8')).trim(), 'hex');
}

export type Verificacao = { ok: true } | { ok: false; motivo: string };

/** Confere assinatura HMAC do corpo + horário (janela de 5 min). */
export function verificarAssinatura(corpo: Buffer, ts: string | undefined, assinatura: string | undefined, chaves: Buffer[], agora = Date.now()): Verificacao {
  if (!ts || !assinatura) return { ok: false, motivo: 'sem assinatura' };
  const t = Number(ts);
  if (!Number.isFinite(t) || Math.abs(agora - t * 1000) > 300_000) return { ok: false, motivo: 'horário fora da janela' };
  const recebida = Buffer.from(assinatura, 'hex');
  for (const k of chaves) {
    const esperada = Buffer.from(assinar(k, ts, corpo), 'hex');
    if (esperada.length === recebida.length && timingSafeEqual(esperada, recebida)) return { ok: true };
  }
  return { ok: false, motivo: 'assinatura inválida' };
}

export type EventoWhatsapp =
  | { tipo: 'mensagem'; telefone: string; texto: string; provedorId: string; nomePerfil: string | null; temMidia: boolean; temAudio?: boolean }
  | { tipo: 'entregue'; provedorId: string }
  | { tipo: 'ignorar'; motivo: string };

/** Normaliza o corpo da Evolution API (v2). Campos inesperados = ignorar. */
export function normalizarEvolution(j: any): EventoWhatsapp {
  const ev = String(j?.event ?? '').toLowerCase().replace('_', '.');
  if (ev === 'messages.update') {
    const d = Array.isArray(j.data) ? j.data[0] : j.data;
    const st = String(d?.status ?? d?.update?.status ?? '');
    const id = d?.keyId ?? d?.key?.id;
    if (id && /DELIVERY_ACK|READ|PLAYED|^3$|^4$/.test(st)) return { tipo: 'entregue', provedorId: String(id) };
    return { tipo: 'ignorar', motivo: 'atualização sem entrega' };
  }
  if (ev !== 'messages.upsert') return { tipo: 'ignorar', motivo: 'evento não tratado' };
  const d = Array.isArray(j.data) ? j.data[0] : j.data;
  const key = d?.key ?? {};
  const jid = String(key.remoteJid ?? '');
  if (key.fromMe) return { tipo: 'ignorar', motivo: 'mensagem própria' };
  if (!jid.endsWith('@s.whatsapp.net')) return { tipo: 'ignorar', motivo: 'grupo, status ou canal' };
  if (!key.id) return { tipo: 'ignorar', motivo: 'sem id' };
  const msg = d?.message ?? {};
  const texto = msg.conversation ?? msg.extendedTextMessage?.text ?? msg.imageMessage?.caption ?? msg.documentMessage?.caption ?? '';
  const temMidia = !!(msg.imageMessage || msg.documentMessage || msg.documentWithCaptionMessage);
  return { tipo: 'mensagem', telefone: '+' + jid.split('@')[0], texto: String(texto).slice(0, 4000), provedorId: String(key.id), nomePerfil: d?.pushName ?? null, temMidia, temAudio: !!msg.audioMessage };
}

/** Assinatura do CRM (wacrm): X-Wacrm-Signature: t=<unix>,v1=<hex HMAC-SHA256(segredo, `${t}.${corpo}`)>. */
export function verificarAssinaturaCrm(corpo: Buffer, cabecalho: string | undefined, segredo: string | null, agora = Date.now()): Verificacao {
  if (!segredo) return { ok: false, motivo: 'CRM sem segredo de webhook configurado' };
  const m = /t=(\d+),v1=([0-9a-f]+)/.exec(cabecalho ?? '');
  if (!m) return { ok: false, motivo: 'sem assinatura' };
  return verificarAssinatura(corpo, m[1], m[2], [Buffer.from(segredo, 'utf8')], agora);
}

export type EventoCrm =
  | { tipo: 'mensagem'; idEntrega: string; contatoId: string; texto: string; provedorId: string; temMidia: boolean; temAudio: boolean }
  | { tipo: 'entregue'; idEntrega: string; provedorId: string }
  | { tipo: 'ignorar'; motivo: string };

export function normalizarCrm(j: any): EventoCrm {
  const d = j?.data ?? {};
  if (j?.event === 'message.status_updated') {
    return ['delivered', 'read'].includes(d.status) && d.whatsapp_message_id
      ? { tipo: 'entregue', idEntrega: String(j.id), provedorId: String(d.whatsapp_message_id) }
      : { tipo: 'ignorar', motivo: 'status sem entrega' };
  }
  if (j?.event !== 'message.received' || !d.contact_id || !j.id) return { tipo: 'ignorar', motivo: 'evento não tratado' };
  const ct = String(d.content_type ?? 'text');
  return {
    tipo: 'mensagem', idEntrega: String(j.id), contatoId: String(d.contact_id), texto: String(d.text ?? '').slice(0, 4000),
    provedorId: String(d.whatsapp_message_id ?? j.id), temMidia: ['image', 'document', 'video'].includes(ct), temAudio: ct === 'audio',
  };
}
