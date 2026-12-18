import type { Executor } from './db.ts';
import { mesmoTelefone, telefoneE164 } from './texto.ts';

/** Configuração estática lida do ambiente (.env local, nunca versionado). */
export interface Ambiente {
  databaseUrl: string;
  redisUrl: string | null;
  porta: number;
  host: string;
  urlPublica: string;
  /** Pimenta para HMAC de CPF. Sem ela não é possível buscar por CPF. */
  pimentaCpf: string;
  /** Trava de hardware: sem 'sim' aqui, nenhum transporte real é sequer construído. */
  permitirEnvioReal: boolean;
  transporte: 'ficticio' | 'crm';
  /** API pública do CRM Perin (functions/v1/cw-api): envio por mensagem.enviar e recebimento por consulta. */
  crm: { url: string; apiKey: string; receber: boolean; intervaloSeg: number } | null;
  /**
   * Minutos em que a Clarinha fica calada numa conversa depois que outra pessoa ou agente (ex.: o Muse ligado
   * ao CRM, ou um atendente) respondeu por lá (CLARINHA_CEDER_MIN). 0 desliga.
   */
  cederMin: number;
  /**
   * Papel da Clarinha (CLARINHA_PAPEL). "completo": identifica, informa e encaminha aos setores (protocolos).
   * "apresentar": só identifica e apresenta o processo; o resto (leads, dúvidas, distribuição aos setores)
   * fica com o Muse/atendentes no CRM, sem protocolo nem aviso aos setores.
   */
  papel: 'completo' | 'apresentar';
  /**
   * Piloto: números de clientes que recebem respostas REAIS mesmo com Dry Run ligado (CLARINHA_NUMEROS_LIBERADOS,
   * separados por vírgula). Todos os outros destinos, inclusive setores, continuam só em prévia.
   */
  numerosLiberados: string[];
  fusoEscritorio: string;
  numeroClarinha: string;
  astrea: { baseUrl: string; clientId: string; clientSecret: string; deviceUrl: string; tokenUrl: string } | null;
}

export const URL_CRM_PADRAO = 'https://crm.alanperinadvogados.com.br/functions/v1/cw-api';

function obrig(env: NodeJS.ProcessEnv, k: string): string {
  const v = env[k];
  if (!v) throw new Error(`Variável de ambiente ${k} não definida. Veja .env.example.`);
  return v;
}

export function lerAmbiente(env: NodeJS.ProcessEnv = process.env): Ambiente {
  const pimenta = obrig(env, 'CLARINHA_PIMENTA_CPF');
  if (pimenta.length < 32) throw new Error('CLARINHA_PIMENTA_CPF precisa ter pelo menos 32 caracteres.');
  const transporte = (env.CLARINHA_TRANSPORTE || 'ficticio') as Ambiente['transporte'];
  if (!['ficticio', 'crm'].includes(transporte)) throw new Error('CLARINHA_TRANSPORTE inválido.');
  const porta = Number(env.CLARINHA_PORTA_INTERNA || 3000);
  return {
    databaseUrl: obrig(env, 'DATABASE_URL'),
    redisUrl: env.REDIS_URL || null,
    porta,
    host: env.CLARINHA_HOST || '127.0.0.1',
    urlPublica: env.CLARINHA_URL_PUBLICA || `http://localhost:${env.CLARINHA_PORTA || porta}`,
    pimentaCpf: pimenta,
    permitirEnvioReal: env.CLARINHA_PERMITIR_ENVIO_REAL === 'sim',
    transporte,
    crm: env.CRM_API_KEY
      ? {
          url: env.CRM_URL || URL_CRM_PADRAO,
          apiKey: env.CRM_API_KEY,
          receber: env.CRM_RECEBER === 'sim',
          intervaloSeg: Math.max(10, Number(env.CRM_INTERVALO_SEG || 15)),
        }
      : null,
    papel: env.CLARINHA_PAPEL === 'apresentar' ? 'apresentar' : 'completo',
    cederMin: Math.max(0, Number(env.CLARINHA_CEDER_MIN ?? 30) || 0),
    numerosLiberados: (env.CLARINHA_NUMEROS_LIBERADOS || '').split(',').map((x) => telefoneE164(x.trim())).filter((x): x is string => !!x),
    fusoEscritorio: env.CLARINHA_FUSO || 'America/Campo_Grande',
    numeroClarinha: env.CLARINHA_NUMERO || '+556796624570',
    astrea:
      env.ASTREA_CLIENT_ID && env.ASTREA_CLIENT_SECRET
        ? {
            baseUrl: env.ASTREA_BASE_URL || 'https://api.astrea.net.br',
            clientId: env.ASTREA_CLIENT_ID,
            clientSecret: env.ASTREA_CLIENT_SECRET,
            deviceUrl: env.ASTREA_DEVICE_URL || '',
            tokenUrl: env.ASTREA_TOKEN_URL || '',
          }
        : null,
  };
}

/** Configuração operacional (alterável pelo painel, com auditoria). */
export interface Operacao {
  dry_run: boolean;
  autonomo: boolean;
  parada_emergencia: boolean;
  prazo_assumir_min: number;
  max_tentativas_verificacao: number;
  expiracao_confirmacao_min: number;
  fonte_desatualizada_horas: number;
  lembretes_extras: { d7: boolean; d3: boolean; d1: boolean };
  horas_evento_proximo: number;
  horas_sem_confirmacao: number;
  ia_externa: boolean;
  audios: boolean;
  relatorios_whatsapp: boolean;
  canal_documentos: string;
  /** Etiqueta exata do Astrea -> setor. Nunca divide texto livre. */
  mapa_etiquetas: Record<string, string>;
  concorrencia_sync: number;
  retencao_dias_mensagens: number;
}

export const OPERACAO_PADRAO: Operacao = {
  dry_run: true,
  autonomo: false,
  parada_emergencia: false,
  prazo_assumir_min: 120,
  max_tentativas_verificacao: 3,
  expiracao_confirmacao_min: 15,
  fonte_desatualizada_horas: 48,
  lembretes_extras: { d7: false, d3: false, d1: false },
  horas_evento_proximo: 48,
  horas_sem_confirmacao: 24,
  ia_externa: false,
  audios: false,
  relatorios_whatsapp: false,
  canal_documentos: 'WhatsApp do setor que acompanha seu processo',
  mapa_etiquetas: {},
  concorrencia_sync: 2,
  retencao_dias_mensagens: 180,
};

export async function lerOperacao(db: Executor): Promise<Operacao> {
  const r = await db.query('SELECT chave, valor FROM config');
  const o: Record<string, unknown> = { ...OPERACAO_PADRAO };
  for (const row of r.rows) if (row.chave in OPERACAO_PADRAO) o[row.chave] = row.valor;
  return o as unknown as Operacao;
}

export async function gravarOperacao<K extends keyof Operacao>(db: Executor, chave: K, valor: Operacao[K]): Promise<void> {
  await db.query(
    `INSERT INTO config (chave, valor, atualizado) VALUES ($1, $2::jsonb, now())
     ON CONFLICT (chave) DO UPDATE SET valor = EXCLUDED.valor, atualizado = now()`,
    [chave, JSON.stringify(valor)],
  );
}

/** Executado em todo início do serviço: Dry Run volta a ficar ligado, sempre. */
export async function aplicarRegrasDeInicio(db: Executor): Promise<void> {
  await gravarOperacao(db, 'dry_run', true);
  await db.query(
    `INSERT INTO auditoria (ator, acao, detalhes) VALUES ('sistema', 'inicio_servico', '{"dry_run": true}')`,
  );
}

/** Destino de cliente liberado para o piloto (respostas reais com Dry Run ligado). */
export function liberadoNoPiloto(amb: Ambiente, destinatarioTipo: string, destino: string): boolean {
  return destinatarioTipo === 'cliente' && amb.numerosLiberados.some((n) => mesmoTelefone(n, destino));
}
