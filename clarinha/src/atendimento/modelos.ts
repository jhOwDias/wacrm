import { contarEmojis, telefoneExibicao } from '../nucleo/texto.ts';

/**
 * Modelos de resposta aprovados. Toda mensagem ao cliente nasce daqui e passa
 * pelo validador determinístico antes de entrar na fila.
 */
export const M = {
  saudacao: () => 'Olá! Sou a Clarinha. Você já é cliente ou gostaria de falar sobre um novo atendimento?',
  pedirIdentificador: () =>
    'Para consultar seu processo, você pode me enviar seu nome completo e seu CPF?',
  identificadorNaoEntendido: () =>
    'Não consegui entender. Você pode me enviar seu nome completo e seu CPF?',
  pedirNomeCompleto: () => 'Obrigada. Para sua segurança, você pode me confirmar seu nome completo?',
  pedirCpf: () => 'Obrigada. Para sua segurança, você pode me confirmar seu CPF?',
  pedirProcessoOuCpf: () => 'Obrigada. Para sua segurança, você pode me enviar o número do seu processo ou o seu CPF?',
  cpfNaoConferiu: () => 'Não consegui confirmar. Você pode conferir e enviar o CPF novamente?',
  nomeNaoEncontradoPedirProcesso: () => 'Não encontrei seu cadastro pelo nome. Você pode me enviar o número do seu processo?',
  homonimoPedirProcesso: () => 'Encontrei mais de um cadastro com esse nome. Você pode me enviar o número do seu processo?',
  processoNaoConferiu: () => 'Não consegui confirmar com esse número. Você pode conferir e enviar o número do processo de novo?',
  faseProcesso: (frase: string, dataTxt: string | null) =>
    `Sobre o seu processo: ${frase}${dataTxt ? `, conforme registro de ${dataTxt}` : ''}. A equipe do setor vai falar com você para explicar os detalhes e os próximos passos.`,
  cadastroConfirmado: () => 'Obrigada, cadastro confirmado.',
  pedirReferenciaProcesso: () =>
    'Encontrei mais de um atendimento. Você pode me enviar o número do processo ou outra referência que você conheça?',
  confirmado: () =>
    'Obrigada, cadastro confirmado. Posso informar o andamento do processo, audiências ou perícias marcadas e documentos pendentes. Como posso ajudar?',
  perguntarEquipe: () =>
    'Para encaminhar ao lugar certo, qual equipe costuma atender você? Trabalhista, Cível, Previdenciário judicial ou Previdenciário administrativo (INSS)?',
  encaminhadoSetor: (nomeSetor: string, whatsapp: string) =>
    `Vou encaminhar seu atendimento ao ${nomeSetor}. A equipe vai falar com você pelo WhatsApp ${telefoneExibicao(whatsapp)}. Você não precisa repetir sua dúvida.`,
  encaminhadoParaRevisao: () =>
    'Vou pedir para a equipe responsável revisar o seu processo e falar com você. Você não precisa repetir sua dúvida.',
  encaminhadoSemDestino: () =>
    'Registrei seu pedido para a equipe identificar quem acompanha o atendimento. Vamos precisar conferir o cadastro antes de passar informações.',
  cadastroNaoLocalizado: () =>
    'Não localizei seu cadastro com essa informação. Vou pedir para a equipe conferir.',
  // Novo atendimento (interessado em contratar): triagem curta antes do Comercial. Nunca pede CPF nem número do processo.
  leadPedirNome: () =>
    'Que bom que você nos procurou! Vou anotar algumas informações para a nossa equipe. Qual é o seu nome completo?',
  leadNomeNaoEntendido: () => 'Não consegui entender. Você pode me enviar seu nome completo?',
  leadPedirNomeDepois: () => 'Anotei o assunto. E qual é o seu nome completo?',
  leadPedirAssunto: (primeiroNome?: string) =>
    `Obrigada${primeiroNome ? `, ${primeiroNome}` : ''}. Em poucas palavras, sobre o que é o assunto? Por exemplo: acidente de trabalho, INSS, aposentadoria, BPC, trabalhista ou cível.`,
  leadAssuntoNaoEntendido: () => 'Não consegui entender. Você pode me contar, em poucas palavras, sobre o que é o assunto?',
  leadPedirCidade: () => 'Entendi. Em qual cidade você mora? Se preferir não informar, é só responder "pular".',
  acrescentadoAoProtocolo: () =>
    'Recebi sua mensagem e acrescentei ao seu pedido de retorno. A equipe vai continuar o atendimento pelo WhatsApp do setor.',
  // Andamentos (seção 5)
  andDocumentoApresentado: () => 'Nossa equipe apresentou um documento no seu processo.',
  andAguardandoJuiz: () => 'Seu processo está aguardando a análise do juiz.',
  andAdministrativoEmAnalise: () => 'Seu pedido está em análise no órgão responsável.',
  andDistribuido: () => 'Seu processo foi distribuído e está no começo da tramitação.',
  andCitacao: () => 'A outra parte foi chamada para participar do processo (citação). Agora o processo segue para as próximas etapas.',
  andPrazoDecorrido: () => 'Terminou um prazo do processo, e ele segue para a próxima etapa.',
  andDespacho: () => 'O juiz deu um despacho para organizar o andamento do processo. Ele segue em andamento.',
  andRemessa: () => 'Seu processo foi enviado para outra etapa ou setor do tribunal e segue em andamento.',
  andMovimentacao: (dataTxt: string | null) =>
    `Seu processo segue em andamento. ${dataTxt ? `A última movimentação foi registrada em ${dataTxt}.` : 'Houve movimentação recente no registro.'} Se quiser que a equipe explique em detalhes, é só me pedir.`,
  andMovimentacaoExplicada: (dataTxt: string | null, frase: string) =>
    `Seu processo teve movimentação${dataTxt ? ` em ${dataTxt}` : ''}: ${frase}. A equipe do escritório acompanha. Se quiser mais detalhes, é só me pedir.`,
  andSemNovidade: () =>
    'Consultei o registro e não encontrei uma movimentação nova desde a última atualização.',
  // Agenda (seção 6)
  avisoCompromisso: (tipo: 'audiencia' | 'pericia', dataTxt: string, horaTxt: string, localTxt: string, orientacao?: string) =>
    `Sua ${tipo === 'audiencia' ? 'audiência' : 'perícia'} está marcada para ${dataTxt}, às ${horaTxt}, em ${localTxt}.` +
    (orientacao ? `\n${orientacao}` : '') +
    '\nVocê pode confirmar que recebeu o aviso?',
  alteracaoCompromisso: (tipo: 'audiencia' | 'pericia', dataTxt: string, horaTxt: string, localTxt: string) =>
    `Houve uma alteração confirmada: sua ${tipo === 'audiencia' ? 'audiência' : 'perícia'} agora está marcada para ${dataTxt}, às ${horaTxt}, em ${localTxt}.\nVocê pode confirmar que recebeu o aviso?`,
  cancelamentoCompromisso: (tipo: 'audiencia' | 'pericia') =>
    `A equipe confirmou que a ${tipo === 'audiencia' ? 'audiência' : 'perícia'} informada anteriormente foi cancelada. Se houver nova data, avisaremos.`,
  confirmacaoNeutra: () =>
    'Olá! Sou a Clarinha. Temos uma informação sobre o seu atendimento. Para sua segurança, você pode me confirmar seu nome completo?',
  recebimentoConfirmado: () => 'Obrigada pela confirmação.',
  semCompromisso: () => 'Não encontrei audiência ou perícia marcada no registro atualizado do seu processo.',
  // Documentos (seção 7)
  pedidoDocumento: (documento: string, canal: string) =>
    `Para dar continuidade ao seu atendimento, precisamos de ${documento}. Você pode enviar pelo ${canal}? Se já enviou, me avise para a equipe conferir.`,
  documentoRecebido: () =>
    'Recebi o arquivo e avisei a equipe para conferir. Se faltar algo, avisaremos.',
  semDocumentoPendente: () => 'Não encontrei pedido de documento pendente para você no momento.',
  audioNaoSuportado: () => 'Ainda não consigo ouvir áudios por aqui. Você pode escrever sua mensagem?',
  pausado: () => '',
};

const PROIBIDOS_CLIENTE: { re: RegExp; motivo: string }[] = [
  { re: /assistente virtual|secret[áa]ria virtual|atendente virtual|rob[ôo]/i, motivo: 'título proibido' },
  { re: /\bsou (a )?advogad/i, motivo: 'simula advogada' },
  { re: /R\$\s?\d|\bhonor[áa]rio/i, motivo: 'valor' },
  { re: /\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/, motivo: 'possível CPF' },
  { re: /senten[çc]a|acordo|indeferi|deferi|concess[ãa]o|procedente|improcedente|alvar[áa]|precat[óo]rio|\bRPV\b/i, motivo: 'teor proibido' },
  { re: /\bpix\b|senha|c[óo]digo de acesso|gov\.br/i, motivo: 'pedido de credencial ou pagamento' },
  { re: /prazo (estimado|de \d)|vai ganhar|chance[s]? de/i, motivo: 'prognóstico ou prazo' },
];

export interface ResultadoValidacao {
  ok: boolean;
  motivos: string[];
}

/** Validador determinístico aplicado a TODA mensagem ao cliente antes da fila. */
export function validarMensagemCliente(texto: string): ResultadoValidacao {
  const motivos: string[] = [];
  if (!texto.trim()) motivos.push('vazia');
  if (contarEmojis(texto) > 2) motivos.push('mais de dois emojis');
  for (const p of PROIBIDOS_CLIENTE) if (p.re.test(texto)) motivos.push(p.motivo);
  // "Clarinha" apenas como nome, e o escritório só pelo nome completo.
  if (/\bescrit[óo]rio perin\b|\bperin advogados\b/i.test(texto) && !/Alan Perin Advogados/.test(texto)) motivos.push('nome do escritório incompleto');
  if (texto.length > 700) motivos.push('longa demais');
  return { ok: motivos.length === 0, motivos };
}
