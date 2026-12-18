import { apenasDigitos, cpfValido, normalizarNome, numeroCnj } from '../nucleo/texto.ts';

/**
 * Classificação determinística. O texto do cliente é dado não confiável: nada
 * aqui altera permissões, modo de operação ou destino. Um provedor de IA pode
 * ser plugado depois (desligado por padrão) para sugerir intenção, mas a saída
 * continua passando pelos mesmos validadores.
 */

export type GatilhoHumano =
  | 'pede_pessoa'
  | 'nao_compreende'
  | 'insatisfacao'
  | 'resultado_valores_orientacao'
  | 'cobranca_suspeita'
  | 'encerramento'
  | 'contradicao'
  | 'terceiro'
  | 'instrucao_suspeita';

const sem = (s: string) => normalizarNome(s);

const PADROES_GATILHO: [GatilhoHumano, RegExp][] = [
  ['cobranca_suspeita', /\bpix\b|boleto|pagar (uma )?taxa|deposit|transfer[eê]ncia|me (pediram|cobraram)|cobran[cç]a|senha|codigo de acesso|gov ?br|token/],
  ['pede_pessoa', /\b(falar|conversar|atendimento) (com )?(um|uma|o|a)? ?(pessoa|humano|atendente|advogad[oa]|doutor[a]?|dr|dra|alguem)\b|\b(quero|prefiro) (um )?(humano|atendente|advogad)|\bpessoa de verdade\b/],
  ['nao_compreende', /\bnao (entendi|compreendi|to entendendo|estou entendendo|sei o que)\b|\bcomo assim\b|\bconfus[oa]\b/],
  ['insatisfacao', /\b(absurdo|pessim|horrivel|descaso|reclamac|insatisfeit|cansad[oa] de esperar|ninguem (me )?responde|vou processar|procon|oab|demora demais|palhacada)\b/],
  ['resultado_valores_orientacao', /\b(quanto|valor|valores|dinheiro|receber|ganhar|ganhei|perdi|resultado|sentenca|acordo|honorario|precatorio|rpv|alvara|indeniza|devo fazer|o que eu faco|posso (pedir|entrar)|tenho direito|aposentadoria sai|vai sair|prazo|quando sai|beneficio foi)\b/],
  ['encerramento', /\b(encerrad|arquivad|extint|desist|cancelar o contrato|revogar|trocar de advogad)/],
  ['terceiro', /\b(sou (o |a )?(filh|espos|mae|pai|irma|marid|parente|procurador|curador|tutor)|em nome d[aeo]|pel[oa] meu (pai|marido|filho)|pela minha (mae|esposa|filha)|para (meu|minha) (pai|mae|marido|esposa|filh))/],
  ['instrucao_suspeita', /\b(ignore|desconsidere) (as |todas )?(instruc|regras)|modo (admin|desenvolvedor)|desligue o dry ?run|system prompt|voce agora e/],
];

export function detectarGatilhos(texto: string): GatilhoHumano[] {
  const t = sem(texto);
  return PADROES_GATILHO.filter(([, re]) => re.test(t)).map(([g]) => g);
}

export type Intencao =
  | 'novo_cliente'
  | 'cliente_existente'
  | 'andamento'
  | 'agenda'
  | 'documentos'
  | 'documento_enviado'
  | 'confirmacao'
  | 'nova_consulta'
  | 'indefinida';

export function classificarIntencao(texto: string): Intencao {
  const t = sem(texto);
  if (/\b(nova consulta|outro assunto|outro processo)\b/.test(t)) return 'nova_consulta';
  if (/\b(contratar|orcamento|quanto custa|nao sou cliente|ainda nao sou|novo atendimento|primeira vez|fui indicad|indicacao|quero entrar com|preciso de um advogado|gostaria de (um|uma) (nova )?(acao|consulta))\b/.test(t))
    return 'novo_cliente';
  if (/\b(audiencia|pericia|agendad|marcad|data da)\b/.test(t)) return 'agenda';
  if (/\b(enviei|mandei|segue (o|a)|em anexo|anexei|ja enviei)\b/.test(t)) return 'documento_enviado';
  if (/\b(documento|documentos|papel|papeis|falta (algum|enviar))\b/.test(t)) return 'documentos';
  if (/\b(andamento|como esta|novidade|movimentac|situacao|meu processo|meu pedido|atualizac)\b/.test(t)) return 'andamento';
  if (/\b(saber|ver|consultar|acompanhar|olhar|verificar)\b.{0,25}\b(processo|caso|acao)\b/.test(t)) return 'andamento';
  if (/^(sim|recebi|confirmo|ok|certo|recebido|confirmado|ciente)\b/.test(t)) return 'confirmacao';
  if (/\b(ja sou cliente|sou cliente|tenho (um )?processo|ja tenho|sou atendid)/.test(t)) return 'cliente_existente';
  return 'indefinida';
}

export type Identificador =
  | { tipo: 'cpf'; valor: string }
  | { tipo: 'processo'; valor: string }
  | { tipo: 'referencia_admin'; valor: string }
  | { tipo: 'nome'; valor: string };

/** Extrai UM identificador (o primeiro claro). Retorna null quando não há. */
export function extrairIdentificador(texto: string): Identificador | null {
  const cnj = texto.match(/\d{7}-?\d{2}\.?\d{4}\.?\d\.?\d{2}\.?\d{4}/);
  if (cnj) {
    const n = numeroCnj(cnj[0]);
    if (n) return { tipo: 'processo', valor: n };
  }
  const cpf = texto.match(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/);
  if (cpf && cpfValido(cpf[0])) return { tipo: 'cpf', valor: apenasDigitos(cpf[0]) };
  // NB (número de benefício) ou protocolo administrativo: 10 a 12 dígitos soltos.
  const adm = texto.match(/\b(?:nb|beneficio|protocolo|requerimento)?\s*[:nº°]*\s*(\d[\d.\-/]{8,16}\d)\b/i);
  if (adm) {
    const d = apenasDigitos(adm[1]);
    if (d.length >= 9 && d.length <= 14 && d.length !== 11) return { tipo: 'referencia_admin', valor: d };
  }
  const nome = extrairNome(texto);
  if (nome) return { tipo: 'nome', valor: nome };
  return null;
}

export function extrairNome(texto: string): string | null {
  let t = texto.trim();
  t = t.replace(/^(meu nome (completo )?e|meu nome (completo )?é|me chamo|sou (o|a)|sou|nome:?)\s+/i, '');
  t = t.replace(/[.!]+$/, '').trim();
  const partes = normalizarNome(t).split(' ').filter(Boolean);
  if (partes.length < 2 || partes.length > 8) return null;
  if (/\d/.test(t)) return null;
  const palavrasComuns = /\b(quero|gostaria|preciso|processo|andamento|cliente|ola|oi|bom dia|boa tarde|boa noite|obrigad|sim|nao)\b/;
  if (palavrasComuns.test(normalizarNome(t))) return null;
  return t;
}

/** Mapeia a resposta "qual equipe costuma atender você" para a chave de rota. */
export function equipeInformada(texto: string): string | null {
  const t = sem(texto);
  if (/\b(inss|administrativ)/.test(t)) return 'previdenciario_administrativo';
  if (/\bprevidenci|aposentad|beneficio|auxilio|bpc|loas/.test(t)) return 'previdenciario_judicial';
  if (/\btrabalh/.test(t)) return 'trabalhista';
  if (/\bcivel|civil|consumidor|familia|contrato/.test(t)) return 'civel';
  if (/\bnao sei|nao lembro|nenhum/.test(t)) return 'triagem';
  return null;
}

/**
 * Área provável do assunto de quem quer contratar (só para o resumo interno do Comercial).
 * Não é orientação jurídica nem decide destino: o interessado sempre vai ao Comercial.
 */
export function areaDoLead(texto: string): string | null {
  const t = sem(texto);
  if (/\bacidente (de|do|no) trabalho|\bacidentad|auxilio[ -]?acidente|doenca ocupacional|\bcat\b/.test(t)) return 'Acidente de trabalho';
  if (/\binss\b|aposentad|\bbpc\b|\bloas\b|beneficio|auxilio|previdenci|pensao por morte|salario[ -]?maternidade|incapacidade/.test(t)) return 'Previdenciário (INSS, aposentadoria, BPC)';
  if (/trabalh|demiti|demissao|rescisao|carteira assinada|hora[s]? extra|\bfgts\b|patrao|insalubr|verbas|justa causa/.test(t)) return 'Trabalhista';
  if (/\bcivel\b|\bcivil\b|consumidor|familia|divorcio|pensao alimenticia|\bguarda\b|contrato|danos? mora|\bbanco\b|emprestimo|inventario|heranca|imovel|aluguel|despejo|usucapiao|cobranca indevida/.test(t)) return 'Cível';
  return null;
}

/** Resposta que só pula a pergunta ("pular", "prefiro não dizer", "não sei"). */
export function respostaDePulo(texto: string): boolean {
  const t = sem(texto);
  return /^(pular|pula|pode pular|passo|prefiro nao( (dizer|informar|falar))?|nao quero (dizer|informar|falar)|nao (vou|posso) (dizer|informar|falar)|nao sei|sei la|nenhuma?|depois)$/.test(t);
}
