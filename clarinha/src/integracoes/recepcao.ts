import { createHash } from 'node:crypto';
import type { Db } from '../nucleo/db.ts';
import { sanitizarErro } from '../nucleo/db.ts';
import type { Ambiente } from '../nucleo/config.ts';
import { alertar } from '../nucleo/registro.ts';
import { mascararTelefone, telefoneE164 } from '../nucleo/texto.ts';
import type { Limitador } from '../nucleo/limitador.ts';
import { receberMensagem, type ResultadoAtendimento } from '../atendimento/conversa.ts';
import { dataHoraNoFuso } from './sincronizacao.ts';
import type { ClienteCrm, ConversaCrm, MensagemCrm } from './crm.ts';

/**
 * Recebimento pelo CRM Perin. O CRM não entrega webhooks a integrações: a documentação manda
 * consultar conversas.listar (com "desde") e ler as mensagens novas com conversa.ver.
 *
 * - Só olha o setor (canal) do número da Clarinha.
 * - Na primeira vez marca o "início" e NÃO responde ao que chegou antes dele.
 * - Guarda, por conversa, até onde já leu (ultima_msg_at do CRM).
 * - As mensagens do CRM não têm id: a chave de repetição é conversa + data + tipo + texto + ordem.
 * - Responde só a mensagens de "cliente"; as do escritório (inclusive as da própria Clarinha) e notas ficam de fora.
 */
export class ReceptorCrm {
  private db: Db;
  private amb: Ambiente;
  private crm: ClienteCrm;
  private limitador: Limitador | null;
  private canalId: string | null = null;
  private rodando = false;

  constructor(db: Db, amb: Ambiente, crm: ClienteCrm, limitador: Limitador | null = null) {
    this.db = db;
    this.amb = amb;
    this.crm = crm;
    this.limitador = limitador;
  }

  private async inicio(): Promise<Date> {
    const r = (await this.db.query(`SELECT valor FROM config WHERE chave='crm_inicio'`)).rows[0];
    if (r) return new Date(r.valor);
    const agora = new Date();
    await this.db.query(
      `INSERT INTO config (chave, valor, atualizado) VALUES ('crm_inicio', $1::jsonb, now()) ON CONFLICT (chave) DO NOTHING`,
      [JSON.stringify(agora.toISOString())],
    );
    return new Date((await this.db.query(`SELECT valor FROM config WHERE chave='crm_inicio'`)).rows[0].valor);
  }

  /** Textos que a própria Clarinha mandou a este número (para não confundir com outro atendente). */
  private async textosDaClarinha(telefone: string): Promise<Set<string>> {
    const r = await this.db.query(
      `SELECT texto FROM fila_saida WHERE destinatario_e164=$1 AND criado > now() - interval '2 days'`, [telefone]);
    return new Set(r.rows.map((x: { texto: string }) => normalizarTexto(x.texto)));
  }

  /** Uma rodada de consulta. Devolve quantas mensagens de clientes foram entregues ao atendimento. */
  async ciclo(): Promise<{ conversas: number; mensagens: number; resultados: ResultadoAtendimento[] }> {
    if (this.rodando) return { conversas: 0, mensagens: 0, resultados: [] };
    this.rodando = true;
    try {
      const inicio = await this.inicio();
      if (!this.canalId) this.canalId = (await this.crm.canalDoNumero(this.amb.numeroClarinha)).canal_id;
      const ultimo = (await this.db.query(`SELECT max(ultima_vista) m FROM crm_conversas`)).rows[0]?.m as Date | null;
      // Janela com folga de 10 min para não perder mensagens gravadas fora de ordem.
      const desde = new Date(Math.max(inicio.getTime(), (ultimo ? new Date(ultimo).getTime() : 0) - 10 * 60_000));
      const conversas: ConversaCrm[] = [];
      for (let pagina = 1; pagina <= 20; pagina++) {
        const p = await this.crm.conversas({ canal_id: this.canalId, desde: desde.toISOString(), grupos: false, limite: 100, pagina });
        conversas.push(...p.conversas);
        if (p.conversas.length < 100 || conversas.length >= p.total) break;
      }
      let n = 0;
      const resultados: ResultadoAtendimento[] = [];
      // Da mais antiga para a mais recente.
      conversas.sort((a, b) => String(a.ultima_msg_at ?? '').localeCompare(String(b.ultima_msg_at ?? '')));
      for (const cv of conversas) {
        if (cv.grupo || !cv.ultima_msg_at) continue;
        const ultimaMsg = new Date(cv.ultima_msg_at);
        const visto = (await this.db.query(`SELECT ultima_vista FROM crm_conversas WHERE conversa_id=$1`, [cv.id])).rows[0]?.ultima_vista as Date | undefined;
        const marca = visto ? new Date(visto) : inicio;
        if (ultimaMsg <= marca) continue;
        const det = await this.crm.conversa(cv.id, 30);
        const telefone = telefoneE164(String(det.conversa.telefone ?? cv.telefone ?? ''));
        const novas = telefone ? novasDoCliente(det.mensagens, marca, this.amb.fusoEscritorio) : [];
        if (telefone && novas.length && this.amb.cederMin > 0) {
          const proprios = await this.textosDaClarinha(telefone);
          const outro = outroAtendenteRecente(det.mensagens, proprios, new Date(), this.amb.cederMin, this.amb.fusoEscritorio);
          if (outro) {
            // Outra pessoa ou agente (ex.: Muse pelo CRM) está conversando: a Clarinha não responde por cima.
            await alertar(this.db, 'conversa_com_outro_atendente', 'info',
              `Conversa respondida por "${outro}" nos últimos ${this.amb.cederMin} min; a Clarinha ficou calada.`, mascararTelefone(telefone));
            novas.length = 0;
          }
        }
        if (telefone) {
          for (const m of novas) {
            if (this.limitador && !(await this.limitador.permitir(telefone))) {
              await alertar(this.db, 'excesso_mensagens', 'aviso', 'Excesso de mensagens de um mesmo número; descartadas temporariamente.', mascararTelefone(telefone));
              continue;
            }
            const tipo = String(m.msg.tipo ?? 'texto').toLowerCase();
            const audio = /audio|áudio|ptt|voz/.test(tipo);
            const midia = !audio && tipo !== 'texto' && tipo !== 'text';
            resultados.push(await receberMensagem(this.db, this.amb, {
              telefone,
              texto: audio ? '' : String(m.msg.texto ?? ''),
              provedorId: `crm:${chaveMensagem(cv.id, m.msg, m.ordem)}`,
              nomePerfil: cv.nome ?? null,
              temAudio: audio,
              temMidia: midia,
              contatoCrm: det.contato,
            }));
            n++;
          }
        }
        await this.db.query(
          `INSERT INTO crm_conversas (conversa_id, ultima_vista) VALUES ($1,$2)
           ON CONFLICT (conversa_id) DO UPDATE SET ultima_vista=GREATEST(crm_conversas.ultima_vista, EXCLUDED.ultima_vista), atualizado=now()`,
          [cv.id, ultimaMsg],
        );
      }
      await this.db.query(`UPDATE alertas SET resolvido_em=now() WHERE tipo='crm_recepcao_falhou' AND resolvido_em IS NULL`);
      // Marca do último ciclo bem-sucedido: o supervisor avisa se ela envelhecer.
      await this.db.query(
        `INSERT INTO config (chave, valor, atualizado) VALUES ('crm_ultimo_ciclo_ok', to_jsonb(now()), now())
         ON CONFLICT (chave) DO UPDATE SET valor=EXCLUDED.valor, atualizado=now()`,
      );
      return { conversas: conversas.length, mensagens: n, resultados };
    } catch (e) {
      this.canalId = null;
      await alertar(this.db, 'crm_recepcao_falhou', 'critico', `Recebimento pelo CRM falhou: ${sanitizarErro(e)}`).catch(() => {});
      throw e;
    } finally {
      this.rodando = false;
    }
  }
}

/**
 * "dd/mm/aaaa hh:mm" no fuso do escritório → instante. O CRM real manda com vírgula
 * ("17/12/2026, 17:07"), ao contrário do exemplo da documentação: aceita as duas formas.
 */
export function lerDataCrm(s: string, fuso: string): Date | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{4}),?\s+(\d{2}):(\d{2})/.exec(String(s ?? '').trim());
  if (!m) return null;
  return dataHoraNoFuso(`${m[3]}-${m[2]}-${m[1]}`, `${m[4]}:${m[5]}`, fuso);
}

export function chaveMensagem(conversaId: string, m: MensagemCrm, ordem: number): string {
  return createHash('sha256').update([conversaId, m.data, m.tipo ?? '', m.texto ?? '', ordem].join('|')).digest('hex').slice(0, 40);
}

/**
 * Mensagens do cliente posteriores à marca. A data do CRM vem em minutos: entra todo o minuto
 * da marca, e a chave de repetição descarta o que já foi tratado.
 */
export function novasDoCliente(msgs: MensagemCrm[], marca: Date, fuso: string): { msg: MensagemCrm; ordem: number }[] {
  const contagem = new Map<string, number>();
  const out: { msg: MensagemCrm; ordem: number }[] = [];
  for (const m of msgs) {
    const k = [m.data, m.tipo ?? '', m.texto ?? ''].join('|');
    const ordem = contagem.get(k) ?? 0;
    contagem.set(k, ordem + 1);
    if (m.de !== 'cliente') continue;
    const t = lerDataCrm(m.data, fuso);
    if (!t || t.getTime() + 60_000 <= marca.getTime()) continue;
    out.push({ msg: m, ordem });
  }
  return out;
}

function normalizarTexto(t: string): string {
  return String(t ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Nome de quem respondeu pelo escritório nos últimos `minutos`, quando não foi a Clarinha (autor diferente e
 * texto que ela não enviou). Serve para ela ceder a conversa ao Muse ou a um atendente. null = ninguém.
 */
export function outroAtendenteRecente(msgs: MensagemCrm[], proprios: Set<string>, agora: Date, minutos: number, fuso: string): string | null {
  for (const m of msgs) {
    if (m.de !== 'escritorio') continue;
    const t = lerDataCrm(m.data, fuso);
    if (!t || agora.getTime() - t.getTime() > minutos * 60_000) continue;
    if (/clarinha/i.test(String(m.autor ?? ''))) continue;
    if (proprios.has(normalizarTexto(String(m.texto ?? '')))) continue;
    return String(m.autor ?? '').trim() || 'outro atendente';
  }
  return null;
}
