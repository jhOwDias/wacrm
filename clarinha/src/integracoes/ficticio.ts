/**
 * Dados FICTÍCIOS para demonstração offline, simulador e testes. Nenhum nome, CPF ou
 * telefone daqui pertence a uma pessoa real conhecida; telefones usam a faixa 67 90000-00xx.
 */
import type { Db } from '../nucleo/db.ts';
import { transacao } from '../nucleo/db.ts';
import { gravarOperacao, type Ambiente } from '../nucleo/config.ts';
import { auditar } from '../nucleo/registro.ts';
import { hashCpf, normalizarNome } from '../nucleo/texto.ts';
import { ErroFonte, type AndamentoAstrea, type CompromissoAstrea, type Fonte, type Pagina, type ProcessoAstrea } from './astrea.ts';
import { sincronizar } from './sincronizacao.ts';
import { ROTAS_PADRAO } from '../atendimento/roteamento.ts';

/** Destinos confirmados pelo escritório (seção 2 da especificação). */
export const SETORES_ESCRITORIO = [
  { id: 'comercial', nome: 'Comercial', descricao: 'Novos clientes, indicação, contratação, orçamento', whatsapp: '+556792248254' },
  { id: 'previdenciario_judicial', nome: 'Setor Previdenciário (Judicial)', descricao: 'Processo previdenciário judicial', whatsapp: '+556792384124' },
  { id: 'civel', nome: 'Setor Cível', descricao: 'Atendimento cível', whatsapp: '+556792847728' },
  { id: 'trabalhista', nome: 'Setor Trabalhista', descricao: 'Atendimento trabalhista', whatsapp: '+556791327557' },
  { id: 'previdenciario_administrativo', nome: 'Setor Previdenciário Administrativo', descricao: 'Setor Previdenciário Administrativo', whatsapp: '+556791200075' },
];

/** Cadastra setores, a Clarinha (como número próprio, nunca destino) e as rotas. Idempotente. */
export async function cadastrarDestinos(db: Db, amb: Ambiente): Promise<void> {
  await transacao(db, async (c) => {
    for (const s of SETORES_ESCRITORIO) {
      await c.query(
        `INSERT INTO setores (id, nome, descricao, whatsapp_e164) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING`,
        [s.id, s.nome, s.descricao, s.whatsapp],
      );
    }
    await c.query(
      `INSERT INTO setores (id, nome, descricao, whatsapp_e164, e_clarinha) VALUES ('clarinha','Clarinha','Número exclusivo da Clarinha',$1,true) ON CONFLICT (id) DO NOTHING`,
      [amb.numeroClarinha],
    );
    for (const r of ROTAS_PADRAO) {
      const setor = SETORES_ESCRITORIO.some((s) => s.id === r.chave) ? r.chave : null;
      await c.query(`INSERT INTO rotas (chave, descricao, setor_id) VALUES ($1,$2,$3) ON CONFLICT (chave) DO NOTHING`, [r.chave, r.descricao, setor]);
    }
    await auditar(c, 'sistema', 'destinos_cadastrados', 'setores', null, { origem: 'especificação v1.1' });
  });
}

export interface ComportamentoFonte {
  tamanhoPagina?: number;
  /** Responde 429 (com Retry-After) uma vez nesta página. */
  erro429NaPagina?: number;
  /** Devolve um cursor já usado nesta página. */
  cursorRepetidoNaPagina?: number;
  /** Lança falha (API indisponível) nesta página: simula importação truncada. */
  falharNaPagina?: number;
}

export class FonteFicticia implements Fonte {
  chamadas = 0;
  private ja429 = false;
  processos: ProcessoAstrea[];
  andamentos: Record<string, AndamentoAstrea[]>;
  compromissos: CompromissoAstrea[];
  comp: ComportamentoFonte;
  constructor(d: { processos: ProcessoAstrea[]; andamentos: Record<string, AndamentoAstrea[]>; compromissos: CompromissoAstrea[] }, comp: ComportamentoFonte = {}) {
    this.processos = d.processos; this.andamentos = d.andamentos; this.compromissos = d.compromissos; this.comp = comp;
  }
  private paginar<T>(lista: T[], cursor: string | undefined, prefixo: string): Pagina<T> {
    const tam = this.comp.tamanhoPagina ?? 3;
    const pagina = cursor ? Number(cursor.split(':')[1]) : 0;
    const items = lista.slice(pagina * tam, (pagina + 1) * tam);
    const temMais = (pagina + 1) * tam < lista.length;
    return { items, ...(temMais ? { nextCursor: `${prefixo}:${pagina + 1}` } : {}) };
  }
  async paginaProcessos(_f: Record<string, unknown>, cursor?: string) {
    this.chamadas++;
    const pagina = cursor ? Number(cursor.split(':')[1]) : 0;
    if (this.comp.erro429NaPagina === pagina && !this.ja429) { this.ja429 = true; throw new ErroFonte('RATE_LIMIT_EXCEEDED', 429, 1); }
    if (this.comp.falharNaPagina === pagina) throw new ErroFonte('UPSTREAM_UNAVAILABLE', 400);
    const r = this.paginar(this.processos, cursor, 'proc');
    // Cursor repetido: devolve como próximo o mesmo cursor recebido.
    if (this.comp.cursorRepetidoNaPagina === pagina && cursor) r.nextCursor = cursor;
    return r;
  }
  async paginaAndamentos(caseId: string, _f: Record<string, unknown>, cursor?: string) {
    this.chamadas++;
    return this.paginar(this.andamentos[caseId] ?? [], cursor, 'hist');
  }
  async paginaCompromissos(f: Record<string, unknown>, cursor?: string) {
    this.chamadas++;
    const tipo = (f.activityType as string[])[0];
    return this.paginar(this.compromissos.filter((c) => c.activityType === tipo), cursor, 'cal');
  }
}

const D = (dias: number) => new Date(Date.now() + dias * 86400_000).toISOString().slice(0, 10);

/** Massa de dados fictícia no formato da API do Astrea. */
export function dadosFicticios() {
  const P = (id: string, numero: string, titulo: string, tags: string[], clientes: string[], extra: Partial<ProcessoAstrea> = {}): ProcessoAstrea => ({
    id, lawsuitNumber: numero, caseType: 'LAWSUIT', title: titulo, status: 'ACTIVE', tags: tags.map((name) => ({ name })),
    customers: clientes.map((name) => ({ name })), lawsuitType: { name: 'Procedimento Comum Cível' }, lastMovementDate: new Date().toISOString(), ...extra,
  });
  const processos: ProcessoAstrea[] = [
    P('1001', '0001234-56.2025.5.24.0001', 'Reclamação trabalhista', ['Trabalhista'], ['Maria Aparecida Souza'], { lawsuitType: { name: 'Ação Trabalhista - Rito Ordinário' } }),
    P('1002', '0005678-90.2025.8.12.0001', 'Ação de cobrança', ['Cível'], ['João Carlos Lima']),
    P('1003', '5001234-11.2025.4.03.6000', 'Benefício por incapacidade', ['Previdenciário Judicial'], ['Ana Paula Ferreira']),
    P('1004', '', 'Requerimento de aposentadoria no INSS', ['Previdenciário Administrativo'], ['Pedro Henrique Alves'], { caseType: 'CASE' }),
    P('1005', '0009999-01.2025.5.24.0002', 'Reclamação trabalhista', ['Trabalhista'], ['José da Silva Santos']),
    P('1006', '0004444-22.2025.5.24.0003', 'Reclamação trabalhista', ['Trabalhista'], ['Carla Mendes Rocha']),
    P('1007', '0003333-33.2025.8.12.0002', 'Indenização', ['Cível'], ['Carla Mendes Rocha']),
    P('1008', '0002222-44.2024.8.12.0003', 'Ação revisional', ['Cível'], ['Roberto Nunes Prado'], { status: 'INACTIVE' }),
    P('1009', '0007777-55.2025.5.24.0004', 'Reclamação trabalhista', ['Trabalhista'], ['Lúcia Rocha Campos']),
    P('1010', '0006666-66.2025.8.12.0004', 'Ação de obrigação de fazer', ['Cível'], ['Fernanda Dias Moura']),
    P('1011', '0005555-77.2025.5.24.0005', 'Reclamação trabalhista', ['Trabalhista'], ['Marcos Teixeira Lopes']),
    P('1012', '0008888-88.2025.8.12.0005', 'Procedimento comum', [], ['Sandra Oliveira Reis']),
  ];
  const H = (id: string, texto: string, dias = 0, type = 'CLIPPING'): AndamentoAstrea => ({ id, description: texto, date: new Date(Date.now() - dias * 86400_000).toISOString(), type });
  const andamentos: Record<string, AndamentoAstrea[]> = {
    '1001': [H('h1', 'Juntada de petição da parte autora.')],
    '1002': [H('h2', 'Autos conclusos para decisão.')],
    '1003': [H('h3', 'Intime-se a parte autora para juntar laudo médico atualizado e comprovante de residência, no prazo de 15 dias.')],
    '1004': [H('h4', 'Requerimento em análise no órgão.', 0, 'MANUALLY')],
    '1005': [H('h5', 'Autos conclusos para despacho.')],
    '1006': [H('h6', 'Juntada de petição da parte autora.')],
    '1007': [H('h7', 'Autos conclusos para decisão.')],
    '1008': [H('h8', 'Processo arquivado definitivamente.')],
    '1009': [H('h9', 'Juntada de petição da parte autora.')],
    '1010': [H('h10', 'Emende a parte autora a inicial, no prazo de 15 dias.')],
    '1011': [H('h11', 'Sentença: julgo procedente o pedido. Intime-se a parte autora para juntar comprovante de residência.')],
    '1012': [H('h12', 'Autos conclusos para decisão.')],
  };
  const compromissos: CompromissoAstrea[] = [
    { id: '501', activityType: 'HEARING', title: 'Audiência de instrução', dateStart: `${D(10)}T12:00:00Z`, timeStart: '14:00', status: 'IN_PROGRESS',
      caseId: '1002', courthouse: 'Fórum de Campo Grande', courthouseRoom: '3ª Vara Cível', address: 'Rua da Paz, 14', addressType: 'PHYSICAL_ADDRESS' },
  ];
  return { processos, andamentos, compromissos };
}

/** CPFs fictícios com dígitos verificadores válidos (gerados para teste). */
export const PESSOAS = [
  { nome: 'Maria Aparecida Souza', cpf: '11144477735', tel: '+5567900000001' },
  { nome: 'João Carlos Lima', cpf: '52998224725', tel: '+5567900000002' },
  { nome: 'Ana Paula Ferreira', cpf: '39053344705', tel: '+5567900000003' },
  { nome: 'Pedro Henrique Alves', cpf: '15350946056', tel: '+5567900000004', nb: '1234567890' },
  { nome: 'José da Silva Santos', cpf: '74682489070', tel: '+5567900000005' },
  { nome: 'Carla Mendes Rocha', cpf: '28625587887', tel: '+5567900000006' },
  { nome: 'Roberto Nunes Prado', cpf: '86288366757', tel: '+5567900000008' },
  { nome: 'Lúcia Rocha Campos', cpf: '04252011043', tel: null },
  { nome: 'Fernanda Dias Moura', cpf: '73211898050', tel: '+5567900000010' },
  { nome: 'Marcos Teixeira Lopes', cpf: '96163864093', tel: '+5567900000011' },
  { nome: 'Sandra Oliveira Reis', cpf: '32496285060', tel: '+5567900000012' },
];

export const MAPA_ETIQUETAS_FICTICIO = {
  Trabalhista: 'trabalhista',
  'Cível': 'civel',
  'Previdenciário Judicial': 'previdenciario_judicial',
  'Previdenciário Administrativo': 'previdenciario_administrativo',
};

/** Carrega a massa fictícia pelo MESMO caminho da sincronização real e faz os vínculos locais revisados. */
export async function semearFicticio(db: Db, amb: Ambiente): Promise<void> {
  await cadastrarDestinos(db, amb);
  await gravarOperacao(db, 'mapa_etiquetas', MAPA_ETIQUETAS_FICTICIO);
  const r = await sincronizar(db, amb, new FonteFicticia(dadosFicticios()), { tipo: 'inicial', dormir: async () => {} });
  if (r.status !== 'concluida') throw new Error('falha ao semear: ' + r.erro);
  await transacao(db, async (c) => {
    for (const p of PESSOAS) {
      const cl = (await c.query(`SELECT id FROM clientes WHERE nome_normalizado=$1`, [normalizarNome(p.nome)])).rows[0];
      if (!cl) continue;
      await c.query(`UPDATE clientes SET cpf_hash=$2, cpf_final=$3 WHERE id=$1`, [cl.id, hashCpf(p.cpf, amb.pimentaCpf), p.cpf.slice(-2)]);
      if (p.tel) {
        await c.query(
          `INSERT INTO contatos (cliente_id, telefone_e164, origem, verificado, revisado_por) VALUES ($1,$2,'vinculo_local_revisado',true,'semente-ficticia')
           ON CONFLICT DO NOTHING`, [cl.id, p.tel],
        );
      }
      if (p.nb) await c.query(`UPDATE processos SET referencias_admin = ARRAY[$2] WHERE id IN (SELECT processo_id FROM processo_clientes WHERE cliente_id=$1)`, [cl.id, p.nb]);
    }
    // Homônimo local: outra pessoa com o mesmo nome do cliente José, em outro processo.
    const hom = (await c.query(
      `INSERT INTO clientes (origem, origem_id, nome, nome_normalizado, cpf_hash, cpf_final) VALUES ('local','homonimo-1','José da Silva Santos',$1,$2,'00')
       ON CONFLICT (origem, origem_id) DO UPDATE SET nome=EXCLUDED.nome RETURNING id`,
      [normalizarNome('José da Silva Santos'), hashCpf('12345678909', amb.pimentaCpf)],
    )).rows[0];
    await c.query(`INSERT INTO contatos (cliente_id, telefone_e164, origem, verificado) VALUES ($1,'+5567900000099','vinculo_local_revisado',true) ON CONFLICT DO NOTHING`, [hom.id]);
    await auditar(c, 'sistema', 'semente_ficticia', null, null, {});
  });
}
