/**
 * Linha de comando (usada pelo launcher Windows dentro do contêiner):
 *   node src/cli.ts migrar
 *   node src/cli.ts semear-ficticio
 *   node src/cli.ts criar-admin --email pessoa@exemplo.com [--papel admin|supervisor|atendente]
 *   node src/cli.ts ingresso --email pessoa@exemplo.com      -> imprime o link de entrada descartável
 *   node src/cli.ts gerar-segredos                          -> imprime segredos fortes para o .env
 *   node src/cli.ts simular --telefone +5567900000001 "texto"  (somente Dry Run)
 *   node src/cli.ts testar-envio --numero 5567...           -> 1 mensagem real, só para CLARINHA_NUMERO_TESTE
 *   node src/cli.ts reavaliar-encerramentos                  -> refaz a suspensão por encerramento pelo último andamento
 */
import { randomBytes } from 'node:crypto';
import { criarPool, migrar } from './nucleo/db.ts';
import { lerAmbiente, lerOperacao } from './nucleo/config.ts';
import { criarIngresso, criarUsuario, type Papel } from './http/auth.ts';
import { semearFicticio, cadastrarDestinos } from './integracoes/ficticio.ts';
import { receberMensagem } from './atendimento/conversa.ts';
import { ClienteCrm } from './integracoes/crm.ts';
import { apenasDigitos } from './nucleo/texto.ts';
import { transacao } from './nucleo/db.ts';
import { reavaliarEncerramento } from './integracoes/sincronizacao.ts';

const [cmd, ...resto] = process.argv.slice(2);
const arg = (n: string) => { const i = resto.indexOf(`--${n}`); return i >= 0 ? resto[i + 1] : undefined; };

if (cmd === 'gerar-segredos') {
  console.log(`POSTGRES_PASSWORD=${randomBytes(24).toString('base64url')}`);
  console.log(`CLARINHA_PIMENTA_CPF=${randomBytes(48).toString('base64url')}`);
  process.exit(0);
}

const amb = lerAmbiente();
const db = criarPool(amb.databaseUrl);
try {
  switch (cmd) {
    case 'migrar':
      console.log('Migrações aplicadas:', (await migrar(db)).join(', ') || 'nenhuma');
      break;
    case 'destinos':
      await migrar(db); await cadastrarDestinos(db, amb); console.log('Destinos cadastrados.');
      break;
    case 'semear-ficticio':
      await migrar(db); await semearFicticio(db, amb); console.log('Dados fictícios carregados.');
      break;
    case 'criar-admin': {
      const email = arg('email');
      if (!email) throw new Error('Informe --email');
      await migrar(db);
      await criarUsuario(db, email, (arg('papel') as Papel) ?? 'admin', arg('nome') ?? '');
      console.log('Usuário pronto.');
      break;
    }
    case 'ingresso': {
      const email = arg('email');
      if (!email) throw new Error('Informe --email');
      const t = await criarIngresso(db, email);
      // O token vai no fragmento (#): não é enviado ao servidor na navegação e a página o apaga do histórico.
      console.log(`${amb.urlPublica}/entrar#t=${t}`);
      break;
    }
    case 'simular': {
      const op = await lerOperacao(db);
      if (!op.dry_run) throw new Error('Simulação só com Dry Run ligado.');
      const tel = arg('telefone') ?? '+5567900000001';
      const texto = resto.filter((x, i) => !x.startsWith('--') && resto[i - 1] !== '--telefone').join(' ');
      const r = await receberMensagem(db, amb, { telefone: tel, texto, provedorId: `cli-${Date.now()}` });
      console.log(JSON.stringify(r, null, 2));
      break;
    }
    case 'testar-envio': {
      // Teste de conectividade do envio pelo CRM, fora da fila e sem mexer no Dry Run nem no modo autônomo.
      // Só aceita o número de teste do .env (CLARINHA_NUMERO_TESTE), e o --numero tem que ser exatamente ele.
      const permitido = apenasDigitos(process.env.CLARINHA_NUMERO_TESTE ?? '');
      const numero = apenasDigitos(arg('numero') ?? '');
      if (permitido.length < 12) throw new Error('Defina CLARINHA_NUMERO_TESTE no .env (DDI+DDD+número) para usar o teste de envio.');
      if (numero !== permitido) throw new Error('Envio de teste recusado: o número não é o CLARINHA_NUMERO_TESTE do .env.');
      if (!amb.crm) throw new Error('CRM não configurado (CRM_API_KEY).');
      const crm = new ClienteCrm(amb.crm);
      const canal = await crm.canalDoNumero(amb.numeroClarinha);
      const r = await crm.enviar({ canal_id: canal.canal_id, numero, texto: 'Teste de envio da Clarinha. Pode ignorar esta mensagem.', autor: 'Clarinha' });
      console.log(`Enviado pelo setor "${canal.nome}". Conversa: ${r.conversa_id ?? '?'}`);
      break;
    }
    case 'reavaliar-encerramentos': {
      // Processos suspensos pela regra de encerramento: decide de novo só pelo último andamento.
      const ids = (await db.query(
        `SELECT DISTINCT substr(referencia, 10) AS id FROM pendencias WHERE tipo='processo_encerramento' AND status='aberta' AND referencia LIKE 'processo:%'`,
      )).rows.map((r: { id: string }) => r.id);
      const total = { suspenso: 0, liberado: 0, sem_mudanca: 0 };
      for (const id of ids) total[await transacao(db, (c) => reavaliarEncerramento(c, id))]++;
      console.log(`Reavaliados ${ids.length}: continuam suspensos ${total.suspenso}, liberados ${total.liberado}.`);
      break;
    }
    default:
      console.log('Comandos: migrar | destinos | semear-ficticio | criar-admin --email X | ingresso --email X | gerar-segredos | simular --telefone T "texto" | testar-envio --numero N | reavaliar-encerramentos');
  }
} catch (e) {
  console.error('Erro:', e instanceof Error ? e.message : e);
  process.exitCode = 1;
} finally {
  await db.end();
}
