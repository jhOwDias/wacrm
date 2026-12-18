import { criarPool, migrar, sanitizarErro, transacao } from './nucleo/db.ts';
import { aplicarRegrasDeInicio, gravarOperacao, lerAmbiente, lerOperacao } from './nucleo/config.ts';
import { alertar } from './nucleo/registro.ts';
import { Limitador } from './nucleo/limitador.ts';
import { criarServidor } from './http/servidor.ts';
import { ClienteCrm } from './integracoes/crm.ts';
import { ReceptorCrm } from './integracoes/recepcao.ts';
import { criarTransporte } from './integracoes/transporte.ts';
import { despacharFila } from './atendimento/fila.ts';
import { verificarPrazos } from './atendimento/encaminhamento.ts';
import { verificarConfirmacoes } from './atendimento/agenda.ts';
import { cadastrarDestinos } from './integracoes/ficticio.ts';
import { ClienteAstrea, CofreTokens } from './integracoes/astrea.ts';
import { sincronizar } from './integracoes/sincronizacao.ts';
import { aplicarRetencao } from './nucleo/retencao.ts';
import { supervisionar } from './supervisor.ts';

const amb = lerAmbiente();
const inicioProcesso = new Date();
const db = criarPool(amb.databaseUrl);

await migrar(db);
await aplicarRegrasDeInicio(db); // Dry Run ligado em TODO reinício
// Sincronização que estava rodando quando o serviço parou não continua sozinha: fica marcada como interrompida.
await db.query(`UPDATE sincronizacoes SET status='interrompida' WHERE status='executando'`);
if (!(await db.query('SELECT 1 FROM setores LIMIT 1')).rowCount) await cadastrarDestinos(db, amb);

// Sistema ficou desligado? Avisa a equipe do atraso; nada vencido é enviado automaticamente.
const bat = (await db.query(`SELECT atualizado FROM config WHERE chave='ultimo_batimento'`)).rows[0];
if (bat && Date.now() - new Date(bat.atualizado).getTime() > 30 * 60_000) {
  const horas = Math.round((Date.now() - new Date(bat.atualizado).getTime()) / 3600_000);
  await alertar(db, 'sistema_offline', 'critico', `A Clarinha ficou fora do ar por cerca de ${horas} h. Avisos do período podem ter atrasado; confira a agenda.`);
}

const crm = amb.crm ? new ClienteCrm(amb.crm) : null;
const transporte = criarTransporte(amb, crm ?? undefined);
const limitador = new Limitador(amb.redisUrl);
const receptor = crm && amb.crm!.receber ? new ReceptorCrm(db, amb, crm, limitador) : null;

let astrea: ClienteAstrea | null = null;
let sincronizando = false;
const executarSync = async (tipo: 'inicial' | 'incremental') => {
  if (!astrea || sincronizando) return;
  sincronizando = true;
  try { await sincronizar(db, amb, astrea, { tipo }); } finally { sincronizando = false; }
};
if (amb.astrea) {
  astrea = new ClienteAstrea(amb.astrea, new CofreTokens(process.env.CLARINHA_DIR_DADOS || '/dados', amb.pimentaCpf));
}

const servidor = criarServidor({
  db, amb, limitador,
  sincronizar: astrea ? executarSync : undefined,
  receberCrm: receptor ? async () => { const r = await receptor.ciclo(); return { conversas: r.conversas, mensagens: r.mensagens }; } : undefined,
  autorizarAstrea: astrea
    ? async () => {
        const d = await astrea!.iniciarAutorizacao();
        astrea!.aguardarAutorizacao(d.device_code, d.interval, d.expires_in)
          .then(() => alertar(db, 'astrea_autorizado', 'info', 'Astrea autorizado. Rode a importação inicial pelo painel.'))
          .catch((e) => alertar(db, 'astrea_autorizacao_falhou', 'aviso', `Autorização do Astrea não concluída: ${sanitizarErro(e)}`));
        return { verification_uri_complete: d.verification_uri_complete, user_code: d.user_code };
      }
    : undefined,
});
servidor.listen(amb.porta, amb.host, () => {
  console.log(`[clarinha] painel em ${amb.urlPublica} (Dry Run ligado; envio: ${transporte.nome}; recebimento pelo CRM: ${receptor ? 'ligado' : 'desligado'})`);
});

// Laços de trabalho.
setInterval(async () => {
  try {
    await despacharFila(db, amb, transporte);
  } catch (e) { console.error('[fila]', sanitizarErro(e)); }
}, 10_000).unref();

setInterval(async () => {
  try {
    await gravarOperacao(db, 'ultimo_batimento' as never, new Date().toISOString() as never);
    const op = await lerOperacao(db);
    await transacao(db, async (c) => { await verificarPrazos(c, op); await verificarConfirmacoes(c, amb, op); });
  } catch (e) { console.error('[monitor]', sanitizarErro(e)); }
}, 60_000).unref();

// Recebimento pelo CRM: consulta periódica do setor da Clarinha (o CRM não envia webhooks a integrações).
if (receptor) {
  setInterval(() => { receptor.ciclo().catch((e) => console.error('[crm]', sanitizarErro(e))); }, amb.crm!.intervaloSeg * 1000).unref();
}

// Retenção: uma vez por dia (e no início).
const reter = () => lerOperacao(db).then((op) => aplicarRetencao(db, op.retencao_dias_mensagens)).catch((e) => console.error('[retencao]', sanitizarErro(e)));
void reter();
setInterval(reter, 24 * 3600_000).unref();

// Sincronização incremental periódica (só com Astrea autorizado). Prioriza novidades e agenda.
setInterval(() => { executarSync('incremental').catch(() => {}); }, Number(process.env.CLARINHA_SYNC_MIN || 15) * 60_000).unref();

// Supervisor: confere a saúde de tudo e levanta alertas (com dedupe). Nunca envia mensagens.
const supervisorMin = Math.max(1, Number(process.env.CLARINHA_SUPERVISOR_MIN || 15));
setInterval(async () => {
  try {
    const op = await lerOperacao(db);
    const achados = await supervisionar(db, amb, op, new Date(), { syncMin: Number(process.env.CLARINHA_SYNC_MIN || 15), inicioProcesso });
    if (achados.length) console.warn(`[supervisor] ${achados.length} achado(s): ${achados.map((a) => a.chave).join(', ')}`);
  } catch (e) { console.error('[supervisor]', sanitizarErro(e)); }
}, supervisorMin * 60_000).unref();

const parar = async () => { servidor.close(); await db.end().catch(() => {}); process.exit(0); };
process.on('SIGTERM', parar);
process.on('SIGINT', parar);
