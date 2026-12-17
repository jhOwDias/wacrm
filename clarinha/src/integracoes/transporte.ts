import type { Ambiente } from '../nucleo/config.ts';
import { apenasDigitos } from '../nucleo/texto.ts';

/** Adaptador substituível de envio. */
export interface Transporte {
  readonly nome: string;
  enviar(destinoE164: string, texto: string, idempotencia: string): Promise<{ provedorId: string }>;
}

/** Transporte fictício: não faz conexão nenhuma. Usado em Dry Run, simulador e testes. */
export class TransporteFicticio implements Transporte {
  readonly nome = 'ficticio';
  readonly enviados: { destino: string; texto: string }[] = [];
  /** Destinos que devem falhar (para testar repetição de uma só mensagem). */
  readonly falharPara = new Set<string>();
  async enviar(destino: string, texto: string, idempotencia: string) {
    if (this.falharPara.has(destino)) throw new Error('falha simulada do provedor');
    this.enviados.push({ destino, texto });
    return { provedorId: 'ficticio-' + idempotencia.slice(0, 16) };
  }
}

/**
 * Evolution API (WhatsApp Web via QR). Integração NÃO OFICIAL: pode desconectar ou
 * causar banimento do número. Use apenas com o número exclusivo da Clarinha, com
 * autorização expressa do escritório. Só é construída com CLARINHA_PERMITIR_ENVIO_REAL=sim.
 */
export class TransporteEvolution implements Transporte {
  readonly nome = 'evolution';
  private cfg: NonNullable<Ambiente['evolution']>;
  constructor(amb: Ambiente) {
    if (!amb.permitirEnvioReal) throw new Error('Envio real não autorizado neste ambiente.');
    if (!amb.evolution) throw new Error('Evolution API não configurada.');
    this.cfg = amb.evolution;
  }
  async enviar(destino: string, texto: string) {
    const url = `${this.cfg.url.replace(/\/$/, '')}/message/sendText/${encodeURIComponent(this.cfg.instancia)}`;
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', apikey: this.cfg.apiKey },
      body: JSON.stringify({ number: apenasDigitos(destino), text: texto }),
      signal: AbortSignal.timeout(15000),
    });
    if (!r.ok) throw new Error(`provedor respondeu HTTP ${r.status}`);
    const j = (await r.json().catch(() => ({}))) as { key?: { id?: string } };
    return { provedorId: j.key?.id ?? `evolution-${Date.now()}` };
  }
}

/**
 * API pública do CRM (wacrm): POST /api/v1/messages com { to, type: 'text', text }.
 * Usa o WhatsApp configurado no CRM (normalmente a API oficial da Meta): fora da janela
 * de 24 h, avisos iniciados pelo escritório exigem modelo (template) aprovado.
 */
export class TransporteCrm implements Transporte {
  readonly nome = 'crm';
  private cfg: NonNullable<Ambiente['crm']>;
  constructor(amb: Ambiente) {
    if (!amb.permitirEnvioReal) throw new Error('Envio real não autorizado neste ambiente.');
    if (!amb.crm) throw new Error('CRM não configurado.');
    this.cfg = amb.crm;
  }
  async enviar(destino: string, texto: string, idempotencia: string) {
    const r = await fetch(`${this.cfg.url.replace(/\/$/, '')}/api/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.cfg.apiKey}`, 'idempotency-key': idempotencia },
      body: JSON.stringify({ to: destino, type: 'text', text: texto }),
      signal: AbortSignal.timeout(15000),
    });
    const j = (await r.json().catch(() => ({}))) as { data?: { whatsapp_message_id?: string; message_id?: string }; error?: { code?: string } };
    if (!r.ok) throw new Error(`CRM respondeu HTTP ${r.status} ${j.error?.code ?? ''}`.trim());
    return { provedorId: j.data?.whatsapp_message_id ?? j.data?.message_id ?? `crm-${Date.now()}` };
  }
}

export function criarTransporte(amb: Ambiente): Transporte {
  if (amb.transporte === 'crm' && amb.permitirEnvioReal && amb.crm) return new TransporteCrm(amb);
  if (amb.transporte === 'evolution' && amb.permitirEnvioReal && amb.evolution) return new TransporteEvolution(amb);
  return new TransporteFicticio();
}
