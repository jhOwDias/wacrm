import type { Db } from '../nucleo/db.ts';
import { transacao } from '../nucleo/db.ts';
import type { Ambiente, Operacao } from '../nucleo/config.ts';
import { auditar } from '../nucleo/registro.ts';
import { assumirProtocolo as assumir, resolverProtocolo as resolver, resumoParaSetor } from '../atendimento/encaminhamento.ts';
import { enfileirar, repetirFalhas } from '../atendimento/fila.ts';
import { destinoInternoValido, setorPorId } from '../atendimento/roteamento.ts';
import { M } from '../atendimento/modelos.ts';

export const assumirProtocolo = (db: Db, id: string, ator: string) => transacao(db, (c) => assumir(c, id, ator));
export const resolverProtocolo = (db: Db, id: string, ator: string) => transacao(db, (c) => resolver(c, id, ator));
export const repetirFalhasOuNada = (db: Db, id: string, ator: string) => transacao(db, (c) => repetirFalhas(c, id, ator));

/** Triagem humana: define o setor de um protocolo pendente e só então registra o aviso ao setor. */
export async function definirSetorProtocolo(db: Db, amb: Ambiente, op: Operacao, protocoloId: string, setorId: string, ator: string) {
  await transacao(db, async (c) => {
    const p = (await c.query(`SELECT * FROM protocolos WHERE id=$1 FOR UPDATE`, [protocoloId])).rows[0];
    if (!p || p.estado !== 'pendente_triagem') throw new Error('Protocolo não está pendente de triagem.');
    const setor = await setorPorId(c, setorId);
    if (!destinoInternoValido(setor, amb.numeroClarinha)) throw new Error('Setor sem WhatsApp válido.');
    await c.query(`UPDATE protocolos SET setor_id=$2, estado='aberto', prioridade='normal' WHERE id=$1`, [protocoloId, setor.id]);
    await enfileirar(c, amb, {
      finalidade: 'resumo_setor', destinatarioTipo: 'setor', destinatario: setor.whatsapp_e164, setorId: setor.id, protocoloId,
      texto: resumoParaSetor(Number(p.numero), {
        conversaId: p.conversa_id, telefone: p.telefone_e164, motivo: p.motivo, verificacao: p.verificacao, nomeExibicao: p.nome_exibicao,
        proximoPasso: p.proximo_passo, assuntoChave: p.assunto_chave,
      }),
      chave: `protocolo:${protocoloId}:triagem`, motivo: `triagem humana por ${ator}`,
    }, op);
    await enfileirar(c, amb, {
      finalidade: 'aviso_encaminhamento', destinatarioTipo: 'cliente', destinatario: p.telefone_e164, protocoloId, conversaId: p.conversa_id,
      texto: M.encaminhadoSetor(setor.nome, setor.whatsapp_e164), chave: `protocolo:${protocoloId}:triagem`, motivo: 'setor definido na triagem',
    }, op);
    await c.query(`UPDATE pendencias SET status='resolvida', resolvido_em=now(), resolvido_por=$2 WHERE referencia=$1 AND status='aberta'`, [`protocolo:${protocoloId}`, ator]);
    await auditar(c, ator, 'protocolo_triado', 'protocolo', protocoloId, { setor: setor.id });
  });
}
