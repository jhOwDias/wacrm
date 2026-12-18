import { apenasDigitos, cpfValido, mesmoTelefone } from '../nucleo/texto.ts';

/**
 * Cliente da API pública do CRM Perin (functions/v1/cw-api).
 * Todo pedido é POST com JSON { action, ... } e o token no cabeçalho x-api-key.
 * O token nunca aparece em mensagens de erro nem em logs.
 */
export class ErroCrm extends Error {
  status: number;
  constructor(status: number, msg: string) {
    super(msg);
    this.status = status;
  }
}

export interface SetorCrm { canal_id: string; nome: string; numero: string; conectado: boolean }

export interface ConversaCrm {
  id: string;
  protocolo?: number;
  nome?: string | null;
  telefone?: string | null;
  grupo?: boolean;
  situacao?: string;
  canal_id?: string;
  ultima_msg_at?: string | null;
  ultima_msg_de?: 'cliente' | 'escritorio' | string | null;
}

export interface MensagemCrm {
  data: string; // dd/mm/aaaa hh:mm (horário de Campo Grande)
  de: 'cliente' | 'escritorio' | 'nota interna' | string;
  autor?: string | null;
  tipo?: string | null;
  texto?: string | null;
}

/** Contato do CRM ligado ao celular da conversa. O CPF só fica em memória, para conferência. */
export interface ContatoCrm { nome: string | null; cpf: string | null }

/** CPF dos campos personalizados do contato ("CPF", "CPF/CNPJ"...). CNPJ ou valor inválido: null. */
export function cpfDosCampos(campos: Record<string, unknown> | null | undefined): string | null {
  for (const [k, v] of Object.entries(campos ?? {})) {
    if (!/cpf/i.test(k)) continue;
    const d = apenasDigitos(String(v ?? ''));
    if (d.length === 11 && cpfValido(d)) return d;
  }
  return null;
}

export type FetchCrm = (url: string, init: RequestInit) => Promise<Response>;

export class ClienteCrm {
  private url: string;
  private apiKey: string;
  private fetchImpl: FetchCrm;
  constructor(cfg: { url: string; apiKey: string }, fetchImpl: FetchCrm = (u, i) => fetch(u, i)) {
    this.url = cfg.url;
    this.apiKey = cfg.apiKey;
    this.fetchImpl = fetchImpl;
  }

  async chamar<T = any>(action: string, params: Record<string, unknown> = {}): Promise<T> {
    let r: Response;
    try {
      r = await this.fetchImpl(this.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': this.apiKey },
        body: JSON.stringify({ action, ...params }),
        signal: AbortSignal.timeout(20000),
      });
    } catch (e) {
      throw new ErroCrm(0, `CRM inacessível (${(e as Error).name})`);
    }
    const j = (await r.json().catch(() => ({}))) as { error?: string };
    if (!r.ok) {
      const motivo = r.status === 401 ? 'token do CRM inválido ou revogado' : String(j.error ?? '').slice(0, 300);
      throw new ErroCrm(r.status, `CRM respondeu HTTP ${r.status}${motivo ? `: ${motivo}` : ''}`);
    }
    return j as T;
  }

  async setores(): Promise<SetorCrm[]> {
    return (await this.chamar<{ setores?: SetorCrm[] }>('setores.listar')).setores ?? [];
  }

  /** Setor (canal) do CRM cujo número é o da Clarinha. Sem ele, o CRM mandaria pelo primeiro setor conectado. */
  async canalDoNumero(numeroE164: string): Promise<SetorCrm> {
    const s = (await this.setores()).find((x) => mesmoTelefone('+' + apenasDigitos(x.numero), numeroE164));
    if (!s) throw new ErroCrm(400, 'o número da Clarinha não aparece em setores.listar do CRM');
    if (!s.conectado) throw new ErroCrm(503, `o setor "${s.nome}" (número da Clarinha) está desconectado no CRM`);
    return s;
  }

  async enviar(p: { canal_id: string; numero: string; texto: string; autor?: string }): Promise<{ conversa_id?: string; membro_id?: string }> {
    return this.chamar('mensagem.enviar', { ...p, numero: apenasDigitos(p.numero) });
  }

  async conversas(filtros: Record<string, unknown>): Promise<{ total: number; conversas: ConversaCrm[] }> {
    const j = await this.chamar<{ total?: number; conversas?: ConversaCrm[] }>('conversas.listar', filtros);
    return { total: Number(j.total ?? 0), conversas: j.conversas ?? [] };
  }

  async conversa(conversaId: string, mensagens = 30): Promise<{ conversa: ConversaCrm; mensagens: MensagemCrm[]; contato: ContatoCrm | null }> {
    const j = await this.chamar<{ conversa?: ConversaCrm; mensagens?: MensagemCrm[]; contato?: { nome?: string | null; campos?: Record<string, unknown> | null } | null }>('conversa.ver', {
      conversa_id: conversaId, mensagens, notas_internas: false,
    });
    return {
      conversa: j.conversa ?? ({ id: conversaId } as ConversaCrm),
      mensagens: j.mensagens ?? [],
      contato: j.contato ? { nome: j.contato.nome ?? null, cpf: cpfDosCampos(j.contato.campos) } : null,
    };
  }
}
