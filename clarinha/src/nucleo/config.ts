import type { Executor } from './db.ts';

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
  transporte: 'ficticio' | 'evolution' | 'crm';
  evolution: { url: string; instancia: string; apiKey: string } | null;
  /** API pública do CRM (wacrm): envio por POST /api/v1/messages e recebimento por webhook assinado. */
  crm: { url: string; apiKey: string; segredoWebhook: string | null } | null;
  dirChaveAssinador: string;
  fusoEscritorio: string;
  numeroClarinha: string;
  astrea: { baseUrl: string; clientId: string; clientSecret: string; deviceUrl: string; tokenUrl: string } | null;
}

function obrig(env: NodeJS.ProcessEnv, k: string): string {
  const v = env[k];
  if (!v) throw new Error(`Variável de ambiente ${k} não definida. Veja .env.example.`);
  return v;
}

export function lerAmbiente(env: NodeJS.ProcessEnv = process.env): Ambiente {
  const pimenta = obrig(env, 'CLARINHA_PIMENTA_CPF');
  if (pimenta.length < 32) throw new Error('CLARINHA_PIMENTA_CPF precisa ter pelo menos 32 caracteres.');
  const transporte = (env.CLARINHA_TRANSPORTE || 'ficticio') as Ambiente['transporte'];
  if (!['ficticio', 'evolution', 'crm'].includes(transporte)) throw new Error('CLARINHA_TRANSPORTE inválido.');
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
    evolution:
      env.EVOLUTION_URL && env.EVOLUTION_INSTANCIA && env.EVOLUTION_API_KEY
        ? { url: env.EVOLUTION_URL, instancia: env.EVOLUTION_INSTANCIA, apiKey: env.EVOLUTION_API_KEY }
        : null,
    crm: env.CRM_URL && env.CRM_API_KEY ? { url: env.CRM_URL, apiKey: env.CRM_API_KEY, segredoWebhook: env.CRM_WEBHOOK_SECRET || null } : null,
    dirChaveAssinador: env.CLARINHA_DIR_CHAVE_ASSINADOR || '/run/clarinha-assinador',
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
