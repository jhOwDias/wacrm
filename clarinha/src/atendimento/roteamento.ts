import type { Executor } from '../nucleo/db.ts';
import { mesmoTelefone } from '../nucleo/texto.ts';

export interface Setor {
  id: string;
  nome: string;
  whatsapp_e164: string | null;
  e_clarinha: boolean;
  ativo: boolean;
  validado: boolean;
}

export const ROTAS_PADRAO: { chave: string; descricao: string }[] = [
  { chave: 'comercial', descricao: 'Novos clientes, indicação, contratação, orçamento' },
  { chave: 'previdenciario_judicial', descricao: 'Processo previdenciário judicial' },
  { chave: 'previdenciario_administrativo', descricao: 'Pedido administrativo no INSS' },
  { chave: 'civel', descricao: 'Atendimento cível' },
  { chave: 'trabalhista', descricao: 'Atendimento trabalhista' },
  { chave: 'outras_areas', descricao: 'Outras áreas sem setor definido' },
  { chave: 'triagem', descricao: 'Triagem sem setor identificado' },
];

export async function setorPorId(db: Executor, id: string | null): Promise<Setor | null> {
  if (!id) return null;
  const r = await db.query('SELECT * FROM setores WHERE id = $1', [id]);
  return r.rows[0] ?? null;
}

export async function setorDaRota(db: Executor, chave: string): Promise<Setor | null> {
  const r = await db.query(
    'SELECT s.* FROM rotas r JOIN setores s ON s.id = r.setor_id WHERE r.chave = $1 AND s.ativo',
    [chave],
  );
  return r.rows[0] ?? null;
}

/**
 * Um destino interno só é aceito se for o WhatsApp oficial de um setor cadastrado,
 * ativo, diferente do número da Clarinha. Números vindos de mensagens de clientes
 * ou publicações nunca chegam aqui, porque o destino sempre sai da tabela setores.
 */
export function destinoInternoValido(setor: Setor | null, numeroClarinha: string): setor is Setor & { whatsapp_e164: string } {
  if (!setor || !setor.ativo || setor.e_clarinha || !setor.whatsapp_e164) return false;
  if (mesmoTelefone(setor.whatsapp_e164, numeroClarinha)) return false;
  return true;
}

/** Telefone que pertence a um setor interno (ou à própria Clarinha): nunca tratar como cliente. */
export async function eNumeroInterno(db: Executor, telefone: string, numeroClarinha: string): Promise<boolean> {
  if (mesmoTelefone(telefone, numeroClarinha)) return true;
  const r = await db.query('SELECT whatsapp_e164 FROM setores WHERE whatsapp_e164 IS NOT NULL');
  return r.rows.some((s: { whatsapp_e164: string }) => mesmoTelefone(s.whatsapp_e164, telefone));
}
