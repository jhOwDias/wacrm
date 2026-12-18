import type { Db, Executor } from '../nucleo/db.ts';
import { sanitizarErro, transacao } from '../nucleo/db.ts';
import { lerOperacao, type Ambiente, type Operacao } from '../nucleo/config.ts';
import { alertar, auditar, criarPendencia } from '../nucleo/registro.ts';
import { apenasDigitos, normalizarNome } from '../nucleo/texto.ts';
import { ErroFonte, type CompromissoAstrea, type Fonte, type ProcessoAstrea } from './astrea.ts';
import { classificarAtos } from '../atendimento/andamentos.ts';
import { tratarDocumentosDoAndamento } from '../atendimento/documentos.ts';
import { processarEvento } from '../atendimento/agenda.ts';

export interface OpcoesSync {
  tipo: 'inicial' | 'incremental';
  dormir?: (ms: number) => Promise<void>;
  maxEsperas?: number;
  agora?: Date;
}

const dormirPadrao = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function ymd(d: Date, fuso: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: fuso, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

/** Converte data (yyyy-MM-dd) + hora (HH:mm) no fuso informado para instante UTC. */
export function dataHoraNoFuso(data: string, hora: string, fuso: string): Date {
  const [y, m, d] = data.split('-').map(Number);
  const [h, mi] = hora.split(':').map(Number);
  const palpite = Date.UTC(y, m - 1, d, h, mi);
  const partes = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: fuso, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
      .formatToParts(new Date(palpite)).map((p) => [p.type, p.value]),
  );
  const comoLocal = Date.UTC(+partes.year, +partes.month - 1, +partes.day, +partes.hour, +partes.minute);
  return new Date(palpite - (comoLocal - palpite));
}

/**
 * Setor pelas etiquetas EXATAS do Astrea. Sem etiqueta mapeada: sem setor. Mais de um: conflito,
 * salvo Previdenciário judicial + administrativo juntos: aí decide o tipo do caso no Astrea (CASE = administrativo).
 */
export function setorPelasEtiquetas(tags: string[], mapa: Record<string, string>, caseType?: string | null): { setor: string | null; conflito: boolean } {
  const achados = new Set(tags.map((t) => mapa[t.trim()]).filter(Boolean));
  if (achados.size === 2 && achados.has('previdenciario_judicial') && achados.has('previdenciario_administrativo') && caseType) {
    return { setor: caseType === 'CASE' ? 'previdenciario_administrativo' : 'previdenciario_judicial', conflito: false };
  }
  if (achados.size === 1) return { setor: [...achados][0], conflito: false };
  return { setor: null, conflito: achados.size > 1 };
}

class FalhaSync extends Error {}

async function chamarComPolitica<T>(fn: () => Promise<T>, ctx: { dormir: (ms: number) => Promise<void>; esperas: number; max: number; aoEsperar: (s: number) => Promise<void> }): Promise<T> {
  let falhasServidor = 0;
  // 429 seguidos NESTA chamada. Uma importação grande recebe muitos 429 ao longo do caminho; só desiste
  // se a mesma chamada for recusada muitas vezes seguidas. A espera cresce a cada recusa.
  let seguidas = 0;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ErroFonte) {
        if (e.status === 429) {
          ctx.esperas++;
          if (++seguidas > ctx.max) throw new FalhaSync('limite de requisições excedido repetidamente');
          const s = Math.min(120, Math.max(e.retryAfter ?? 30, 2 * (seguidas - 1)));
          await ctx.aoEsperar(s);
          await ctx.dormir(s * 1000);
          continue;
        }
        if (e.status === 401) throw new FalhaSync('token inválido, expirado ou sessão revogada: autorize de novo');
        if (e.status === 403) throw new FalhaSync(`acesso negado pela API (${e.codigo})`);
        if (e.status >= 500 && ++falhasServidor <= 3) { await ctx.dormir(2000 * falhasServidor); continue; }
        throw e;
      }
      throw e;
    }
  }
}

export async function sincronizar(db: Db, amb: Ambiente, fonte: Fonte, o: OpcoesSync): Promise<{ id: string; status: string; erro?: string }> {
  const dormir = o.dormir ?? dormirPadrao;
  const op = await lerOperacao(db);
  const ultimaOk = (await db.query(`SELECT iniciado FROM sincronizacoes WHERE status='concluida' ORDER BY iniciado DESC LIMIT 1`)).rows[0];
  const filtros: Record<string, unknown> =
    o.tipo === 'incremental' && ultimaOk
      ? { movement: { moved: true, from: ymd(new Date(new Date(ultimaOk.iniciado).getTime() - 86400_000), amb.fusoEscritorio) } }
      : {};
  const sid = (await db.query(
    `INSERT INTO sincronizacoes (tipo, etapa, status, filtros) VALUES ($1,'processos','executando',$2) RETURNING id`,
    [o.tipo, JSON.stringify(filtros)],
  )).rows[0].id as string;
  const atualizar = (campos: Record<string, unknown>) => {
    const ks = Object.keys(campos);
    return db.query(
      `UPDATE sincronizacoes SET ${ks.map((k, i) => `${k}=$${i + 2}`).join(', ')}, ultima_atividade=now() WHERE id=$1`,
      [sid, ...ks.map((k) => (typeof campos[k] === 'object' && campos[k] !== null && !Array.isArray(campos[k]) ? JSON.stringify(campos[k]) : campos[k]))],
    );
  };
  const politica = { dormir, esperas: 0, max: o.maxEsperas ?? 10, aoEsperar: (s: number) => atualizar({ etapa: `aguardando limite (${s}s)` }).then(() => {}) };

  try {
    // 1. Processos: página a página para a área de preparação. A base principal não muda até o fim.
    let cursor: string | undefined;
    const vistos = new Set<string>();
    let paginas = 0, vazias = 0, reinicios = 0;
    const contagens: Record<string, number> = {};
    for (;;) {
      let pagina;
      try {
        pagina = await chamarComPolitica(() => fonte.paginaProcessos(filtros, cursor), politica);
      } catch (e) {
        if (e instanceof ErroFonte && e.codigo === 'INVALID_CURSOR') {
          // Cursor expirado/inválido: recomeça do início; a preparação é idempotente por id.
          if (++reinicios > 2) throw new FalhaSync('cursor inválido repetidamente');
          cursor = undefined; vistos.clear();
          await atualizar({ etapa: 'processos (recomeçando de ponto seguro)' });
          continue;
        }
        throw e;
      }
      for (const it of pagina.items) {
        await db.query(
          `INSERT INTO stg_processos (sincronizacao_id, origem_id, dados) VALUES ($1,$2,$3)
           ON CONFLICT (sincronizacao_id, origem_id) DO UPDATE SET dados=EXCLUDED.dados`,
          [sid, it.id, JSON.stringify(it)],
        );
        const { setor, conflito } = setorPelasEtiquetas((it.tags ?? []).map((t) => t.name ?? ''), op.mapa_etiquetas, it.caseType);
        const area = conflito ? 'conflito' : setor ?? 'sem_setor';
        contagens[area] = (contagens[area] ?? 0) + 1;
      }
      paginas++;
      await atualizar({ paginas, contagens, cursor_atual: pagina.nextCursor ? 'presente' : null, cursores_vistos: [...vistos].map((v) => v.slice(0, 12)) });
      if (!pagina.nextCursor) break;
      if (vistos.has(pagina.nextCursor)) throw new FalhaSync('cursor repetido: a API devolveu um cursor já visto');
      if (!pagina.items.length && ++vazias >= 3) throw new FalhaSync('sem progresso: páginas vazias com cursor');
      vistos.add(pagina.nextCursor);
      cursor = pagina.nextCursor;
    }

    // 2. Aplicação atômica na base principal.
    await atualizar({ etapa: 'aplicando processos' });
    await transacao(db, async (c) => {
      const stg = (await c.query('SELECT dados FROM stg_processos WHERE sincronizacao_id=$1', [sid])).rows;
      for (const { dados } of stg) await aplicarProcesso(c, op, dados as ProcessoAstrea);
      if (o.tipo === 'inicial') {
        const sumidos = (await c.query(
          `UPDATE processos SET status='fora_da_lista_ativa', automacao_suspensa=true, atualizado=now()
           WHERE origem='astrea' AND status='ativo' AND origem_id NOT IN (SELECT origem_id FROM stg_processos WHERE sincronizacao_id=$1)
           RETURNING id`, [sid],
        )).rows;
        for (const p of sumidos) await criarPendencia(c, 'processo_sumiu', 'Processo deixou de constar na lista do Astrea: revisar possível encerramento.', `processo:${p.id}`, 'alta');
      }
    });

    // 3. Andamentos: só de processos com movimentação nova, com concorrência limitada.
    await atualizar({ etapa: 'andamentos' });
    const alvos = (await db.query(
      `SELECT id, origem_id, andamentos_lidos_ate FROM processos
       WHERE origem='astrea' AND (andamentos_lidos_ate IS NULL OR ultima_movimentacao > andamentos_lidos_ate)
       ORDER BY ultima_movimentacao DESC NULLS LAST`,
    )).rows;
    let feitos = 0;
    const fila = [...alvos];
    const trabalhador = async () => {
      for (let p = fila.shift(); p; p = fila.shift()) {
        await sincronizarAndamentos(db, amb, op, fonte, politica, p, o.tipo === 'inicial');
        feitos++;
        if (feitos % 10 === 0) await atualizar({ etapa: `andamentos (${feitos}/${alvos.length})` });
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(op.concorrencia_sync, 4)) }, trabalhador));

    // 4. Compromissos (audiências e perícias) a partir de hoje.
    await atualizar({ etapa: 'compromissos' });
    await sincronizarCompromissos(db, amb, op, fonte, politica, o.tipo === 'inicial', o.agora ?? new Date());

    await atualizar({ etapa: 'concluída', status: 'concluida', concluido: new Date().toISOString() });
    await db.query('DELETE FROM stg_processos WHERE sincronizacao_id=$1', [sid]);
    await auditar(db, 'sistema', 'sincronizacao_concluida', 'sincronizacao', sid, { tipo: o.tipo, paginas });
    return { id: sid, status: 'concluida' };
  } catch (e) {
    const erro = sanitizarErro(e);
    await atualizar({ status: 'falha', erro_sanitizado: erro });
    await alertar(db, 'sincronizacao_falhou', 'critico', `Sincronização ${o.tipo} falhou: ${erro}. A última base válida foi preservada.`, sid);
    return { id: sid, status: 'falha', erro };
  }
}

async function aplicarProcesso(c: Executor, op: Operacao, it: ProcessoAstrea): Promise<void> {
  const tags = (it.tags ?? []).map((t) => t.name ?? '').filter(Boolean);
  const { setor, conflito } = setorPelasEtiquetas(tags, op.mapa_etiquetas, it.caseType);
  const numero = it.lawsuitNumber ? apenasDigitos(it.lawsuitNumber) || null : null;
  const tipo = setor === 'previdenciario_administrativo' || it.caseType === 'CASE' ? 'administrativo' : 'judicial';
  const inativo = it.status === 'INACTIVE';
  const ant = (await c.query(`SELECT id, status, setor_origem FROM processos WHERE origem='astrea' AND origem_id=$1`, [it.id])).rows[0];
  const r = await c.query(
    `INSERT INTO processos (origem, origem_id, numero, tipo, classe, assunto, etiquetas, area_fonte, setor_id, setor_conflito, status,
        automacao_suspensa, atualizado_fonte, ultima_movimentacao)
     VALUES ('astrea',$1,$2,$3,$4,$5,$6,$4,$7,$8,$9,$10, now(), $11)
     ON CONFLICT (origem, origem_id) DO UPDATE SET
       numero=EXCLUDED.numero, classe=EXCLUDED.classe, assunto=EXCLUDED.assunto, etiquetas=EXCLUDED.etiquetas, area_fonte=EXCLUDED.area_fonte,
       tipo = CASE WHEN processos.setor_origem='local_aprovado' THEN processos.tipo ELSE EXCLUDED.tipo END,
       setor_id = CASE WHEN processos.setor_origem='local_aprovado' THEN processos.setor_id ELSE EXCLUDED.setor_id END,
       setor_conflito = CASE WHEN processos.setor_origem='local_aprovado' THEN false ELSE EXCLUDED.setor_conflito END,
       status = CASE WHEN processos.status IN ('arquivado','extinto','desistencia') THEN processos.status ELSE EXCLUDED.status END,
       automacao_suspensa = processos.automacao_suspensa OR EXCLUDED.automacao_suspensa,
       atualizado_fonte = now(), ultima_movimentacao = EXCLUDED.ultima_movimentacao, atualizado = now()
     RETURNING id`,
    [it.id, numero, tipo, it.lawsuitType?.name ?? '', it.title ?? '', tags, setor, conflito, inativo ? 'encerrado' : 'ativo', inativo,
     it.lastMovementDate ?? null],
  );
  const pid = r.rows[0].id;
  if (conflito) await criarPendencia(c, 'conflito_area', `Etiquetas do processo apontam para mais de um setor (${tags.join(' | ')}). Definir o setor.`, `processo:${pid}`);
  if (inativo && ant && ant.status === 'ativo') await criarPendencia(c, 'processo_encerrado', 'Processo passou a INATIVO no Astrea: automação suspensa, revisão humana.', `processo:${pid}`, 'alta');
  for (const cu of it.customers ?? []) {
    if (!cu.name) continue;
    // A API só expõe o nome do cliente (sem CPF/telefone/id): CPF e telefone vêm de vínculo local revisado.
    const nn = normalizarNome(cu.name);
    const cl = (await c.query(
      `INSERT INTO clientes (origem, origem_id, nome, nome_normalizado) VALUES ('astrea', $1, $2, $3)
       ON CONFLICT (origem, origem_id) DO UPDATE SET nome=EXCLUDED.nome, atualizado=now() RETURNING id`,
      ['nome:' + nn, cu.name, nn],
    )).rows[0];
    await c.query(
      `INSERT INTO processo_clientes (processo_id, cliente_id, origem) VALUES ($1,$2,'astrea') ON CONFLICT DO NOTHING`, [pid, cl.id],
    );
  }
}

async function sincronizarAndamentos(
  db: Db, amb: Ambiente, op: Operacao, fonte: Fonte, politica: Parameters<typeof chamarComPolitica>[1],
  p: { id: string; origem_id: string; andamentos_lidos_ate: Date | null }, inicial: boolean,
): Promise<void> {
  const filtros: Record<string, unknown> = { order: 'date', limit: 100 };
  if (p.andamentos_lidos_ate) filtros.beginDate = ymd(new Date(new Date(p.andamentos_lidos_ate).getTime() - 86400_000), amb.fusoEscritorio);
  let cursor: string | undefined;
  const vistos = new Set<string>();
  const inicio = new Date();
  for (;;) {
    const pg = await chamarComPolitica(() => fonte.paginaAndamentos(p.origem_id, filtros, cursor), politica);
    for (const a of pg.items) {
      let texto = a.description ?? '';
      // A listagem corta a descrição em 100 bytes: o texto inteiro só vem por id.
      if (Buffer.byteLength(texto) >= 100 && fonte.andamentoCompleto) {
        texto = (await chamarComPolitica(() => fonte.andamentoCompleto!(p.origem_id, a.id), politica)).description ?? texto;
      }
      const categorias = classificarAtos(texto);
      await transacao(db, async (c) => {
        const ins = await c.query(
          `INSERT INTO andamentos (processo_id, origem_id, fonte_registro, tipo_fonte, texto, categorias, data_publicacao, importacao_inicial)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (origem_id) DO NOTHING RETURNING id`,
          [p.id, `astrea:hist:${a.id}`, `astrea:hist:${a.id}`, a.type === 'CLIPPING' ? 'publicacao' : 'historico', texto, categorias,
           a.date ? a.date.slice(0, 10) : null, inicial],
        );
        if (!ins.rowCount) return; // já conhecido: sem duplicar
        // Na importação inicial todo o histórico chega de uma vez: só o último andamento decide (abaixo).
        if (!inicial && categorias.includes('encerramento')) await suspenderPorEncerramento(c, p.id);
        if (!inicial) {
          await tratarDocumentosDoAndamento(c, amb, op, { id: ins.rows[0].id, processo_id: p.id, texto, categorias, fonte_registro: `astrea:hist:${a.id}` });
        }
      });
    }
    if (!pg.nextCursor) break;
    if (vistos.has(pg.nextCursor)) throw new FalhaSync('cursor repetido em andamentos');
    vistos.add(pg.nextCursor);
    cursor = pg.nextCursor;
  }
  await db.query('UPDATE processos SET andamentos_lidos_ate=$2 WHERE id=$1', [p.id, inicio]);
  if (inicial) await transacao(db, (c) => reavaliarEncerramento(c, p.id));
}

async function suspenderPorEncerramento(c: Executor, processoId: string): Promise<void> {
  await c.query(`UPDATE processos SET automacao_suspensa=true WHERE id=$1`, [processoId]);
  await criarPendencia(c, 'processo_encerramento', 'Andamento indica arquivamento, extinção ou desistência: avisos suspensos, revisão humana.', `processo:${processoId}`, 'alta');
}

/**
 * Decide a suspensão por encerramento pelo ÚLTIMO andamento do processo (regras atuais de classificação).
 * Só desfaz suspensões feitas por esta regra (pendência processo_encerramento aberta); suspensão manual fica.
 */
export async function reavaliarEncerramento(c: Executor, processoId: string): Promise<'suspenso' | 'liberado' | 'sem_mudanca'> {
  const ult = (await c.query(
    `SELECT texto FROM andamentos WHERE processo_id=$1 ORDER BY data_publicacao DESC NULLS LAST, detectado_em DESC LIMIT 1`, [processoId],
  )).rows[0];
  const encerrado = !!ult && classificarAtos(ult.texto).includes('encerramento');
  if (encerrado) { await suspenderPorEncerramento(c, processoId); return 'suspenso'; }
  const pend = await c.query(
    `UPDATE pendencias SET status='resolvida', resolvido_em=now(), resolvido_por='reavaliacao'
     WHERE tipo='processo_encerramento' AND referencia=$1 AND status='aberta' RETURNING id`, [`processo:${processoId}`],
  );
  if (!pend.rowCount) return 'sem_mudanca';
  await c.query(`UPDATE processos SET automacao_suspensa=false WHERE id=$1 AND status='ativo'`, [processoId]);
  return 'liberado';
}

export function compromissoParaEvento(cp: CompromissoAstrea, processoId: string, fuso: string): Parameters<typeof processarEvento>[3] | null {
  let tipo: 'audiencia' | 'pericia' | null = null;
  if (cp.activityType === 'HEARING') tipo = /per[ií]cia/i.test(cp.title ?? '') ? 'pericia' : 'audiencia';
  else if (cp.activityType === 'EVENT' && /per[ií]cia/i.test(cp.title ?? '')) tipo = 'pericia';
  if (!tipo) return null;
  const data = cp.dateStart ? new Intl.DateTimeFormat('en-CA', { timeZone: fuso }).format(new Date(cp.dateStart)) : null;
  const dataHora = data && cp.timeStart && !cp.allDay ? dataHoraNoFuso(data, cp.timeStart, fuso) : null;
  const modalidade = cp.addressType === 'ONLINE_MEETING' ? 'online' : cp.addressType === 'HYBRID_MEETING' ? 'híbrida' : cp.addressType === 'PHYSICAL_ADDRESS' ? 'presencial' : null;
  const local = [cp.courthouse, cp.courthouseRoom, cp.addressType !== 'ONLINE_MEETING' ? cp.address : null].filter(Boolean).join(', ') || null;
  return {
    origemId: `astrea:cal:${cp.id}`, processoId, tipo, status: cp.status === 'CANCELED' ? 'cancelado' : 'agendado', dataHora, fuso,
    modalidade, local, acesso: cp.addressType === 'ONLINE_MEETING' ? cp.address ?? null : null,
    orientacoes: null, // anotações internas (notes) nunca viram orientação ao cliente sem revisão
    fonteRegistro: `astrea:cal:${cp.id}`, dataPublicacao: null, primeiraDisponibilidade: null,
  };
}

async function sincronizarCompromissos(
  db: Db, amb: Ambiente, op: Operacao, fonte: Fonte, politica: Parameters<typeof chamarComPolitica>[1], inicial: boolean, agora: Date,
): Promise<void> {
  for (const tipo of ['HEARING', 'EVENT']) {
    const filtros = { activityType: [tipo], beginDate: ymd(new Date(agora.getTime() - 86400_000), amb.fusoEscritorio), limit: 100 };
    let cursor: string | undefined;
    const vistos = new Set<string>();
    for (;;) {
      const pg = await chamarComPolitica(() => fonte.paginaCompromissos(filtros, cursor), politica);
      for (const cp0 of pg.items) {
        if (!cp0.caseId) continue;
        const proc = (await db.query(`SELECT id FROM processos WHERE origem='astrea' AND origem_id=$1`, [cp0.caseId])).rows[0];
        if (!proc) continue;
        const cp = fonte.compromissoCompleto ? await chamarComPolitica(() => fonte.compromissoCompleto!(cp0.id), politica) : cp0;
        const ev = compromissoParaEvento({ ...cp0, ...cp }, proc.id, amb.fusoEscritorio);
        if (!ev) continue;
        await transacao(db, (c) => processarEvento(c, amb, op, ev, { importacaoInicial: inicial, agora }));
      }
      if (!pg.nextCursor) break;
      if (vistos.has(pg.nextCursor)) throw new FalhaSync('cursor repetido em compromissos');
      vistos.add(pg.nextCursor);
      cursor = pg.nextCursor;
    }
  }
}
