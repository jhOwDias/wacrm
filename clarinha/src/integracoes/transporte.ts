import { liberadoNoPiloto, type Ambiente } from '../nucleo/config.ts';
import { ClienteCrm } from './crm.ts';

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
 * CRM Perin (canal escolhido pelo escritório): action "mensagem.enviar" pelo setor do número
 * da Clarinha (canal_id resolvido por setores.listar), assinada como "Clarinha".
 * Só é construído com CLARINHA_PERMITIR_ENVIO_REAL=sim.
 */
export class TransporteCrm implements Transporte {
  readonly nome = 'crm';
  private crm: ClienteCrm;
  private numero: string;
  private canalId: string | null = null;
  constructor(amb: Ambiente, crm?: ClienteCrm) {
    if (!amb.permitirEnvioReal && !amb.numerosLiberados.length) throw new Error('Envio real não autorizado neste ambiente.');
    if (!amb.crm) throw new Error('CRM não configurado.');
    this.crm = crm ?? new ClienteCrm(amb.crm);
    this.numero = amb.numeroClarinha;
    this.amb = amb;
  }
  private amb: Ambiente;
  async enviar(destino: string, texto: string, idempotencia: string) {
    // Sem a liberação geral do .env, só os números do piloto podem receber (trava independente da fila).
    if (!this.amb.permitirEnvioReal && !liberadoNoPiloto(this.amb, 'cliente', destino)) {
      throw new Error('destino fora do piloto: envio real não autorizado no .env');
    }
    if (!this.canalId) this.canalId = (await this.crm.canalDoNumero(this.numero)).canal_id;
    try {
      const r = await this.crm.enviar({ canal_id: this.canalId, numero: destino, texto, autor: 'Clarinha' });
      return { provedorId: `crm-${r.conversa_id ?? 'conversa'}-${idempotencia.slice(0, 12)}` };
    } catch (e) {
      this.canalId = null; // setor pode ter mudado; resolve de novo na próxima tentativa
      throw e;
    }
  }
}

export function criarTransporte(amb: Ambiente, crm?: ClienteCrm): Transporte {
  if (amb.transporte === 'crm' && amb.crm && (amb.permitirEnvioReal || amb.numerosLiberados.length)) return new TransporteCrm(amb, crm);
  return new TransporteFicticio();
}
