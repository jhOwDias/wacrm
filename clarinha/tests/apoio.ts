/**
 * Apoio aos testes de aceite: banco PostgreSQL local descartável, dados fictícios e
 * REDE EXTERNA BLOQUEADA (fetch e sockets fora do loopback lançam erro e são contados).
 */
import net from 'node:net';
import pg from 'pg';
import { criarPool, migrar, type Db } from '../src/nucleo/db.ts';
import { lerAmbiente, type Ambiente } from '../src/nucleo/config.ts';
import { semearFicticio } from '../src/integracoes/ficticio.ts';
import { receberMensagem, type ResultadoAtendimento } from '../src/atendimento/conversa.ts';

export const rede = { tentativasExternas: 0 };

globalThis.fetch = (async (u: unknown) => {
  rede.tentativasExternas++;
  throw new Error(`rede externa bloqueada nos testes: ${String(u).slice(0, 40)}`);
}) as typeof fetch;

const conectarOriginal = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
  const o = args[0];
  const host = typeof o === 'object' && o !== null ? o.host ?? (o.path ? 'unix' : 'localhost') : typeof args[1] === 'string' ? args[1] : typeof o === 'string' ? 'unix' : 'localhost';
  if (!['127.0.0.1', 'localhost', '::1', 'unix'].includes(host)) {
    rede.tentativasExternas++;
    throw new Error('conexão externa bloqueada nos testes: ' + host);
  }
  return (conectarOriginal as any).apply(this, args);
} as any;

export const URL_TESTE = process.env.CLARINHA_TEST_DATABASE_URL || 'postgres://postgres@127.0.0.1:5544/clarinha_test';

export function ambienteTeste(extra: Record<string, string> = {}): Ambiente {
  return lerAmbiente({
    DATABASE_URL: URL_TESTE,
    CLARINHA_PIMENTA_CPF: 'pimenta-de-teste-com-mais-de-32-caracteres-ok',
    ...extra,
  });
}

/** Zera o banco de teste, aplica migrações e carrega a massa fictícia. */
export async function bancoNovo(amb: Ambiente = ambienteTeste()): Promise<Db> {
  const admin = new pg.Client({ connectionString: URL_TESTE });
  await admin.connect();
  await admin.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await admin.end();
  const db = criarPool(URL_TESTE);
  await migrar(db);
  await semearFicticio(db, amb);
  return db;
}

let seq = 0;
export async function falar(db: Db, amb: Ambiente, telefone: string, ...textos: string[]): Promise<ResultadoAtendimento[]> {
  const out: ResultadoAtendimento[] = [];
  for (const t of textos) out.push(await receberMensagem(db, amb, { telefone, texto: t, provedorId: `teste-${Date.now()}-${seq++}` }));
  return out;
}

export const todas = (rs: ResultadoAtendimento[]) => rs.flatMap((r) => r.respostas).join('\n');

export async function confirmarIdentidade(db: Db, nome: string) {
  await db.query(`UPDATE clientes SET identidade_confirmada_em=now() WHERE nome=$1`, [nome]);
}

export async function processoDe(db: Db, nome: string): Promise<string> {
  return (await db.query(
    `SELECT pc.processo_id FROM processo_clientes pc JOIN clientes c ON c.id=pc.cliente_id WHERE c.nome=$1 AND c.origem='astrea' LIMIT 1`, [nome],
  )).rows[0].processo_id;
}

export async function fila(db: Db, where = 'true', params: unknown[] = []) {
  return (await db.query(`SELECT * FROM fila_saida WHERE ${where} ORDER BY criado`, params)).rows;
}

// ---------------------------------------------------------------- CRM Perin fictício

/** "dd/mm/aaaa hh:mm" em Campo Grande, como o CRM devolve. */
export function dataCrm(d: Date): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/Campo_Grande', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(d).map((x) => [x.type, x.value]));
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`;
}

interface ConvFicticia { id: string; canal_id: string; telefone: string; nome: string; grupo: boolean; ultima_msg_at: string; mensagens: any[]; campos?: Record<string, string> }

/** Imita a API pública do CRM Perin (POST + JSON + x-api-key) sem rede. */
export class CrmFicticio {
  readonly token = 'cwk_token_ficticio_de_teste';
  readonly canalClarinha = 'canal-clarinha';
  readonly pedidos: { action: string; chave: string | null; corpo: any }[] = [];
  readonly enviados: any[] = [];
  conversas: ConvFicticia[] = [];
  revogado = false;
  private seq = 0;

  mensagem(telefone: string, texto: string, opcoes: { de?: string; autor?: string; tipo?: string; grupo?: boolean; canal?: string; quando?: Date; nomeContato?: string; campos?: Record<string, string> } = {}): string {
    const quando = opcoes.quando ?? new Date(Date.now() + 1000);
    let cv = this.conversas.find((c) => c.telefone === telefone && c.canal_id === (opcoes.canal ?? this.canalClarinha));
    if (!cv) {
      cv = { id: `conv-${++this.seq}`, canal_id: opcoes.canal ?? this.canalClarinha, telefone, nome: opcoes.nomeContato ?? 'Contato fictício', grupo: !!opcoes.grupo, ultima_msg_at: quando.toISOString(), mensagens: [], campos: opcoes.campos };
      this.conversas.push(cv);
    }
    cv.mensagens.push({ data: dataCrm(quando), de: opcoes.de ?? 'cliente', autor: opcoes.autor ?? null, tipo: opcoes.tipo ?? 'texto', texto });
    cv.ultima_msg_at = quando.toISOString();
    return cv.id;
  }

  fetch = async (_url: string, init: RequestInit): Promise<Response> => {
    const corpo = JSON.parse(String(init.body));
    const chave = (init.headers as Record<string, string>)['x-api-key'] ?? null;
    this.pedidos.push({ action: corpo.action, chave, corpo });
    const ok = (j: unknown) => new Response(JSON.stringify(j), { status: 200, headers: { 'content-type': 'application/json' } });
    if (chave !== this.token || this.revogado) return new Response(JSON.stringify({ error: 'Token inválido' }), { status: 401 });
    switch (corpo.action) {
      case 'setores.listar':
        return ok({ setores: [
          { canal_id: 'canal-comercial', nome: 'Comercial', numero: '556792248254', conectado: true },
          { canal_id: this.canalClarinha, nome: 'Clarinha', numero: '556796624570', conectado: true },
        ] });
      case 'conversas.listar': {
        let l = this.conversas.filter((c) => !corpo.canal_id || c.canal_id === corpo.canal_id);
        if (corpo.grupos === false) l = l.filter((c) => !c.grupo);
        if (corpo.desde) l = l.filter((c) => c.ultima_msg_at >= new Date(corpo.desde).toISOString());
        l = [...l].sort((a, b) => b.ultima_msg_at.localeCompare(a.ultima_msg_at));
        const limite = corpo.limite ?? 50, pag = corpo.pagina ?? 1;
        return ok({ total: l.length, pagina: pag, limite, conversas: l.slice((pag - 1) * limite, pag * limite).map(({ mensagens, ...c }) => c) });
      }
      case 'conversa.ver': {
        const cv = this.conversas.find((c) => c.id === corpo.conversa_id);
        if (!cv) return new Response(JSON.stringify({ error: 'Conversa não encontrada' }), { status: 404 });
        const msgs = cv.mensagens.filter((m) => corpo.notas_internas !== false || m.de !== 'nota interna');
        const { mensagens, campos, ...conversa } = cv;
        return ok({ conversa, contato: { id: 'ct-' + cv.id, nome: cv.nome, telefone: cv.telefone, campos: campos ?? {} }, mensagens: msgs.slice(-(corpo.mensagens ?? 30)) });
      }
      case 'mensagem.enviar':
        this.enviados.push(corpo);
        return ok({ conversa_id: 'conv-enviada', membro_id: 'membro-clarinha' });
      default:
        return new Response(JSON.stringify({ error: 'ação desconhecida' }), { status: 400 });
    }
  };
}
