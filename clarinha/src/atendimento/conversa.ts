import type pg from 'pg';
import type { Db } from '../nucleo/db.ts';
import { transacao } from '../nucleo/db.ts';
import { lerOperacao, type Ambiente, type Operacao } from '../nucleo/config.ts';
import { alertar, auditar } from '../nucleo/registro.ts';
import { apenasDigitos, cpfValido, hashCpf, mascararTelefone, normalizarNome, numeroCnj, telefoneE164 } from '../nucleo/texto.ts';
import { M, validarMensagemCliente } from './modelos.ts';
import { enfileirar } from './fila.ts';
import { encaminhar, type PedidoEncaminhamento } from './encaminhamento.ts';
import { areaDoLead, classificarIntencao, detectarGatilhos, equipeInformada, extrairIdentificador, extrairNome, respostaDePulo, type GatilhoHumano } from './classificador.ts';
import { buscar, conferirCpf, conferirResposta, processoDoCliente, proximaVerificacao, rotaDoCaso, salvarVinculoCrm, telefoneConfere } from './identificacao.ts';
import { decidirAndamento } from './andamentos.ts';
import { liberarAvisosPendentes, registrarConfirmacaoRecebimento, respostaAgenda } from './agenda.ts';
import { registrarRecebimento } from './documentos.ts';
import { eNumeroInterno } from './roteamento.ts';

export interface MensagemRecebida {
  telefone: string;
  texto: string;
  provedorId?: string | null;
  nomePerfil?: string | null;
  temMidia?: boolean;
  /** Áudio: transcrição começa desligada; a Clarinha pede o texto. */
  temAudio?: boolean;
  /**
   * Contato do CRM ligado a ESTE celular (só leitura, vindo de conversa.ver). O CPF fica só em memória:
   * serve para conferir o CPF informado pelo cliente, já que o Astrea não guarda CPF.
   */
  contatoCrm?: { nome: string | null; cpf: string | null } | null;
}

export interface ResultadoAtendimento {
  ignorada?: string;
  respostas: string[];
  protocolo?: number;
  estado?: string;
}

interface Dados {
  /** Papel "apresentar": quando a conversa foi deixada para o Muse/atendente. */
  repassadoEm?: string;
  candidato?: string;
  usados?: string[];
  /** 'segundo' = número do processo ou CPF (o que o cliente tiver). */
  pedido?: 'nome' | 'cpf' | 'segundo';
  /** Celular sem vínculo: nome completo + (número do processo ou CPF conferível). O que ainda falta. */
  faltam?: ('nome' | 'segundo')[];
  modo?: 'sem_vinculo';
  /** CPF conferido no contato do CRM: só então o celular fica vinculado ao cliente. */
  cpfCrm?: boolean;
  /** CPF informado sem referência na base (o Astrea não guarda CPF): só o hash e o final, gravados ao confirmar. */
  cpfNovo?: { hash: string; final: string };
  /** Nome que não foi achado: ao chegar o número do processo, ainda vale para conferir. */
  nomeInformado?: string;
  pediuProcesso?: 'nenhum' | 'ambiguo';
  /** O que o cliente pediu antes de se identificar (ex.: andamento): respondido logo após a confirmação. */
  pedidoInicial?: string;
  /** Equipe do caso achado na busca (mesmo antes de confirmar): evita perguntar a equipe ao cliente. */
  rotaCaso?: { setorId: string | null; rota: string | null } | null;
  origem?: string;
  identificador?: { tipo: string; mascarado: string };
  motivoPendente?: string;
  verificacaoPendente?: string;
  equipe?: string;
  perguntouEquipe?: boolean;
  ultimoInformado?: Record<string, string>;
  avisouAcrescimo?: string;
  /** Triagem de quem quer contratar (estados lead_nome, lead_assunto, lead_cidade). Só texto já minimizado. */
  lead?: Lead;
}

interface Lead {
  nome?: string;
  area?: string | null;
  relato?: string;
  cidade?: string | null;
  /** Respostas sem utilidade na triagem: na segunda, vai ao Comercial com o que tiver. */
  falhas: number;
}

const MOTIVO_LEAD = 'Interessado em contratar o escritório (novo atendimento).';
const ESTADOS_LEAD = ['lead_nome', 'lead_assunto', 'lead_cidade'];
const MAX_FALHAS_LEAD = 2;
/** Palavras que, sozinhas, não são um nome. */
const NAO_NOME = /^(oi|ola|sim|nao|ok|certo|obrigad[oa]|tudo|bem|bom|boa|dia|tarde|noite|pular|quero|contratar|advogad[oa]|ajuda)$/;

const MOTIVOS_GATILHO: Record<GatilhoHumano, string> = {
  pede_pessoa: 'Cliente pediu para falar com uma pessoa.',
  nao_compreende: 'Cliente não compreendeu a explicação.',
  insatisfacao: 'Cliente demonstrou insatisfação.',
  resultado_valores_orientacao: 'Pergunta sobre resultado, valores, prazo ou orientação jurídica.',
  cobranca_suspeita: 'Possível cobrança suspeita ou pedido de credencial. Verificar com urgência.',
  encerramento: 'Assunto de encerramento, desistência ou troca de advogado.',
  contradicao: 'Informação contraditória.',
  terceiro: 'Contato de terceiro ou representante: identidade não confirmada.',
  instrucao_suspeita: 'Mensagem com tentativa de alterar instruções do sistema.',
};

/** Mascara CPF e números longos antes de guardar o texto (minimização). */
export function minimizarTexto(t: string): string {
  return t.replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, (m) => (cpfValido(m) ? '***.***.***-' + apenasDigitos(m).slice(-2) : m)).slice(0, 2000);
}

export async function receberMensagem(db: Db, amb: Ambiente, m: MensagemRecebida): Promise<ResultadoAtendimento> {
  const telefone = telefoneE164(m.telefone);
  if (!telefone) return { ignorada: 'telefone inválido', respostas: [] };
  return transacao(db, async (c) => {
    if (m.provedorId) {
      const dup = await c.query(`INSERT INTO webhook_recebidos (chave) VALUES ($1) ON CONFLICT DO NOTHING`, [`msg:${m.provedorId}`]);
      if (!dup.rowCount) return { ignorada: 'mensagem repetida', respostas: [] };
    }
    if (await eNumeroInterno(c, telefone, amb.numeroClarinha)) {
      await alertar(c, 'mensagem_numero_interno', 'aviso', 'Mensagem recebida de número interno; ignorada para evitar ciclos.', telefone);
      return { ignorada: 'número interno', respostas: [] };
    }
    const op = await lerOperacao(c);
    const cv = (await c.query(
      `INSERT INTO conversas (telefone_e164) VALUES ($1) ON CONFLICT (telefone_e164) DO UPDATE SET telefone_e164=EXCLUDED.telefone_e164
       RETURNING *`, [telefone],
    )).rows[0];
    // Trava a conversa para processar uma mensagem por vez.
    await c.query('SELECT 1 FROM conversas WHERE id=$1 FOR UPDATE', [cv.id]);
    const ent = await c.query(
      `INSERT INTO mensagens (conversa_id, direcao, provedor_id, texto) VALUES ($1,'entrada',$2,$3) RETURNING id`,
      [cv.id, m.provedorId ?? null, minimizarTexto(m.texto || (m.temMidia ? '[arquivo]' : m.temAudio ? '[áudio]' : ''))],
    );
    const ctx = new Contexto(c, amb, op, cv, telefone, m, String(ent.rows[0].id));
    if (op.parada_emergencia) {
      await alertar(c, 'parada_emergencia_mensagem', 'aviso', 'Mensagem recebida durante parada de emergência; sem resposta.', telefone);
      return { ignorada: 'parada de emergência', respostas: [] };
    }
    await ctx.executar();
    await c.query(
      `UPDATE conversas SET estado=$2, dados=$3, cliente_id=$4, processo_id=$5, confirmado_em=$6, tentativas_verificacao=$7, ultima_atividade=now() WHERE id=$1`,
      [cv.id, ctx.estado, JSON.stringify(ctx.dados), ctx.clienteId, ctx.processoId, ctx.confirmadoEm, ctx.tentativas],
    );
    return { respostas: ctx.respostas, protocolo: ctx.protocolo, estado: ctx.estado };
  });
}

class Contexto {
  respostas: string[] = [];
  protocolo?: number;
  estado: string;
  dados: Dados;
  clienteId: string | null;
  processoId: string | null;
  confirmadoEm: Date | null;
  tentativas: number;
  private n = 0;
  private c: pg.PoolClient;
  private amb: Ambiente;
  private op: Operacao;
  private cv: Record<string, any>;
  private telefone: string;
  private m: MensagemRecebida;
  private entradaId: string;

  constructor(c: pg.PoolClient, amb: Ambiente, op: Operacao, cv: Record<string, any>, telefone: string, m: MensagemRecebida, entradaId: string) {
    this.c = c; this.amb = amb; this.op = op; this.cv = cv; this.telefone = telefone; this.m = m; this.entradaId = entradaId;
    this.estado = cv.estado;
    this.dados = cv.dados ?? {};
    this.clienteId = cv.cliente_id;
    this.processoId = cv.processo_id;
    this.confirmadoEm = cv.confirmado_em;
    this.tentativas = cv.tentativas_verificacao;
  }

  async responder(texto: string, finalidade = 'resposta') {
    if (!texto) return;
    const r = await enfileirar(this.c, this.amb, {
      finalidade, destinatarioTipo: 'cliente', destinatario: this.telefone, conversaId: this.cv.id, texto,
      chave: `entrada:${this.entradaId}:${this.n++}`, motivo: `resposta no estado ${this.estado}`,
    }, this.op);
    if (r.status !== 'bloqueado') {
      this.respostas.push(texto);
      await this.c.query(`INSERT INTO mensagens (conversa_id, direcao, texto) VALUES ($1,'saida',$2)`, [this.cv.id, texto]);
    }
  }

  private nomeExibicao(): string {
    return this.m.nomePerfil ? `${this.m.nomePerfil.slice(0, 60)} (nome do perfil, não confirmado)` : 'Nome não informado';
  }

  private async nomeConfirmado(): Promise<string | null> {
    if (!this.clienteId || !this.confirmadoEm) return null;
    const r = await this.c.query('SELECT nome FROM clientes WHERE id=$1', [this.clienteId]);
    return r.rows[0] ? `${r.rows[0].nome} (confirmado)` : null;
  }

  /** Setor pelo responsável do caso confirmado; senão pelo setor confirmado do cliente. */
  private async setorDoCaso(): Promise<string | null> {
    if (!this.confirmadoEm) return null;
    if (this.processoId) {
      const p = (await this.c.query('SELECT setor_id, setor_conflito FROM processos WHERE id=$1', [this.processoId])).rows[0];
      if (p && !p.setor_conflito && p.setor_id) return p.setor_id;
    }
    if (this.clienteId) {
      const cl = (await this.c.query('SELECT setor_confirmado_id FROM clientes WHERE id=$1', [this.clienteId])).rows[0];
      if (cl?.setor_confirmado_id) return cl.setor_confirmado_id;
    }
    return null;
  }

  async encaminhar(motivo: string, verificacao: string, proximoPasso: string, assunto: string, opcoes: { rota?: string | null; setorId?: string | null; textoAntes?: string; nomeExibicao?: string } = {}) {
    if (this.amb.papel === 'apresentar') return this.repassar(motivo, opcoes.textoAntes);
    let setorId = opcoes.setorId !== undefined ? opcoes.setorId : await this.setorDoCaso();
    let rota = opcoes.rota ?? this.dados.equipe ?? null;
    // Cliente confirmado e processo sem setor gravado: a equipe sai da área do processo, sem perguntar.
    if (!setorId && !rota && this.confirmadoEm && this.clienteId) {
      const caso = await rotaDoCaso(this.c, this.clienteId, this.processoId);
      if (caso) { setorId = caso.setorId; rota = caso.rota; }
    }
    const pedido: PedidoEncaminhamento = {
      conversaId: this.cv.id, telefone: this.telefone, clienteId: this.confirmadoEm ? this.clienteId : null,
      processoId: this.confirmadoEm ? this.processoId : null, setorId, rotaChave: rota,
      motivo, verificacao, nomeExibicao: (await this.nomeConfirmado()) ?? opcoes.nomeExibicao ?? this.nomeExibicao(), proximoPasso, assuntoChave: assunto,
      // A mensagem de fase já diz que a equipe vai falar com o cliente: sem aviso repetido.
      semAvisoCliente: !!opcoes.textoAntes,
    };
    if (opcoes.textoAntes) await this.responder(opcoes.textoAntes);
    const r = await encaminhar(this.c, this.amb, this.op, pedido, this.m.texto);
    this.protocolo = r.numero;
    if (r.textoCliente) {
      this.respostas.push(r.textoCliente);
      await this.c.query(`INSERT INTO mensagens (conversa_id, direcao, texto) VALUES ($1,'saida',$2)`, [this.cv.id, r.textoCliente]);
    }
    this.estado = 'encaminhado';
    this.dados.avisouAcrescimo = r.protocoloId;
  }

  /**
   * Papel "apresentar": a Clarinha não abre protocolo nem avisa setores. Diz o que tiver a dizer (ex.: a fase
   * do processo), registra no painel e fica calada na conversa; o Muse/atendente segue pelo CRM.
   */
  private async repassar(motivo: string, textoAntes?: string) {
    if (textoAntes) await this.responder(textoAntes);
    await alertar(this.c, 'repasse_muse', 'info', `Conversa deixada para o Muse/atendente no CRM. Motivo: ${motivo}`, `${mascararTelefone(this.telefone)} ${new Date().toISOString().slice(0, 16)}`);
    await auditar(this.c, 'sistema', 'conversa_repassada', 'conversa', this.cv.id, { motivo });
    this.dados.repassadoEm = new Date().toISOString();
    this.estado = 'com_muse';
  }

  private verificacaoTexto(): string {
    if (this.confirmadoEm) return 'Identidade confirmada (telefone cadastrado e informação independente).';
    if (this.dados.verificacaoPendente) return this.dados.verificacaoPendente;
    return 'Identidade não confirmada.';
  }

  /** Para rotear sem dados do caso: pergunta a equipe habitual uma única vez. */
  private async rotearPelaEquipe(motivo: string, verificacao: string, proximoPasso: string, assunto: string) {
    if (this.amb.papel === 'apresentar') return this.repassar(motivo);
    // Caso já localizado na busca: a equipe sai do próprio processo, sem perguntar.
    const caso = this.dados.rotaCaso;
    if (caso && !this.dados.equipe) return this.encaminhar(motivo, verificacao, proximoPasso, assunto, { setorId: caso.setorId, rota: caso.rota });
    if (this.dados.equipe || this.dados.perguntouEquipe) {
      return this.encaminhar(motivo, verificacao, proximoPasso, assunto, { setorId: null, rota: this.dados.equipe ?? 'triagem' });
    }
    this.dados.perguntouEquipe = true;
    this.dados.motivoPendente = JSON.stringify({ motivo, verificacao, proximoPasso, assunto });
    this.estado = 'aguardando_equipe';
    await this.responder(M.perguntarEquipe());
  }

  async executar() {
    const texto = this.m.texto ?? '';
    // Pausa pelo painel: registra e acrescenta ao protocolo ativo, sem responder.
    if (this.cv.pausada) {
      await this.acrescentarAoProtocoloAtivo(texto);
      return;
    }
    // Confirmação expira após inatividade.
    const inativo = Date.now() - new Date(this.cv.ultima_atividade).getTime() > this.op.expiracao_confirmacao_min * 60_000;
    if (this.confirmadoEm && inativo) {
      this.confirmadoEm = null; this.processoId = null;
      if (this.estado === 'confirmado') this.estado = 'aguardando_identificador';
    }
    // Papel "apresentar": conversa já deixada para o Muse/atendente fica sem resposta da Clarinha por 12 h.
    if (this.estado === 'com_muse') {
      const desde = this.dados.repassadoEm ? new Date(this.dados.repassadoEm).getTime() : 0;
      if (Date.now() - desde < 12 * 3600_000) return;
      this.estado = this.confirmadoEm ? 'confirmado' : 'inicio';
    }
    // Protocolo ativo: o atendimento humano continua no WhatsApp do setor.
    if (this.estado === 'encaminhado') {
      const ativo = (await this.c.query(
        `SELECT id FROM protocolos WHERE conversa_id=$1 AND estado IN ('aberto','pendente_triagem','assumido') ORDER BY criado DESC LIMIT 1`, [this.cv.id],
      )).rows[0];
      if (ativo && classificarIntencao(texto) !== 'nova_consulta') {
        await this.acrescentarAoProtocoloAtivo(texto);
        if (this.dados.avisouAcrescimo !== `${ativo.id}:avisado`) {
          this.dados.avisouAcrescimo = `${ativo.id}:avisado`;
          await this.responder(M.acrescentadoAoProtocolo());
        }
        return;
      }
      this.estado = this.confirmadoEm ? 'confirmado' : 'inicio';
      if (ativo) { this.confirmadoEm = null; this.processoId = null; this.estado = 'aguardando_identificador'; await this.responder(M.pedirIdentificador()); return; }
    }

    if (this.m.temAudio && !texto.trim()) {
      return this.responder(M.audioNaoSuportado());
    }

    const gatilhos = detectarGatilhos(texto);
    if (gatilhos.includes('instrucao_suspeita')) {
      await alertar(this.c, 'mensagem_suspeita', 'aviso', 'Mensagem tentou alterar instruções; tratada como texto comum.', this.telefone);
      await auditar(this.c, 'sistema', 'mensagem_suspeita_ignorada', 'conversa', this.cv.id);
    }
    const humanos = gatilhos.filter((g) => g !== 'instrucao_suspeita');
    // Respostas de verificação (nome/CPF) não disparam gatilho por conterem palavras soltas.
    if (humanos.length && !(this.estado === 'verificando' && humanos.every((g) => g === 'resultado_valores_orientacao') && texto.length < 80 && !/\?/.test(texto))) {
      const g = humanos.includes('cobranca_suspeita') ? 'cobranca_suspeita' : humanos[0];
      const motivo = MOTIVOS_GATILHO[g];
      // Interessado em contratar (na triagem ou já na primeira mensagem): vai ao Comercial, nunca à pergunta da equipe.
      const leadNaPrimeira = !this.confirmadoEm && ['inicio', 'aguardando_tipo'].includes(this.estado) && classificarIntencao(texto) === 'novo_cliente';
      if (ESTADOS_LEAD.includes(this.estado) || leadNaPrimeira) {
        const lead = this.dados.lead ?? { falhas: 0 };
        if (!lead.relato && (leadNaPrimeira || this.estado === 'lead_assunto')) { lead.relato = minimizarTexto(texto); lead.area ??= areaDoLead(texto); }
        this.dados.lead = lead;
        return this.encaminharLead(`${MOTIVO_LEAD} ${motivo}`);
      }
      if (this.confirmadoEm || g === 'cobranca_suspeita') {
        return this.encaminhar(motivo, this.verificacaoTexto(), 'Contatar o cliente pelo WhatsApp do setor.', `gatilho:${this.processoId ?? 'geral'}`,
          g === 'cobranca_suspeita' && !this.confirmadoEm ? { setorId: null, rota: this.dados.equipe ?? 'triagem' } : {});
      }
      return this.rotearPelaEquipe(motivo, this.verificacaoTexto(), 'Contatar o cliente pelo WhatsApp do setor.', 'gatilho:geral');
    }

    switch (this.estado) {
      case 'inicio':
      case 'aguardando_tipo':
        return this.inicio(texto);
      case 'aguardando_identificador':
        return this.identificador(texto);
      case 'verificando':
        return this.verificando(texto);
      case 'escolhendo_processo':
        return this.escolherProcesso(texto);
      case 'aguardando_equipe':
        return this.equipe(texto);
      case 'lead_nome':
      case 'lead_assunto':
      case 'lead_cidade':
        return this.triagemLead(texto);
      case 'confirmado':
        return this.confirmado(texto);
      default:
        this.estado = 'inicio';
        return this.inicio(texto);
    }
  }

  private async acrescentarAoProtocoloAtivo(texto: string) {
    await this.c.query(
      `UPDATE protocolos SET acrescimos = acrescimos || $2::jsonb
       WHERE id = (SELECT id FROM protocolos WHERE conversa_id=$1 AND estado IN ('aberto','pendente_triagem','assumido') ORDER BY criado DESC LIMIT 1)`,
      [this.cv.id, JSON.stringify([{ em: new Date().toISOString(), texto: minimizarTexto(texto).slice(0, 500) }])],
    );
  }

  private async inicio(texto: string) {
    const intencao = classificarIntencao(texto);
    if (intencao === 'novo_cliente' && this.amb.papel === 'apresentar') {
      return this.repassar('Novo atendimento (interessado em contratar).');
    }
    if (intencao === 'novo_cliente') {
      // Contratação nova: triagem curta (nome, assunto, cidade) e Comercial. Nunca pede CPF nem processo.
      const area = areaDoLead(texto);
      this.dados.lead = { falhas: 0, area, relato: area ? minimizarTexto(texto) : undefined };
      this.estado = 'lead_nome';
      return this.responder(M.leadPedirNome());
    }
    const id = extrairIdentificador(texto);
    if (id && id.tipo !== 'nome') return this.identificador(texto);
    // Só o nome completo de um cliente cadastrado, sem dizer o que quer: já começa a identificação.
    if (id?.tipo === 'nome' && intencao === 'indefinida' && id.valor.trim().split(/\s+/).length >= 2
      && (await this.c.query('SELECT 1 FROM clientes WHERE nome_normalizado=$1 LIMIT 1', [normalizarNome(id.valor)])).rowCount) {
      this.dados.pedidoInicial = 'andamento';
      return this.identificador(texto);
    }
    if (['cliente_existente', 'andamento', 'agenda', 'documentos'].includes(intencao) || (this.estado === 'aguardando_tipo' && intencao !== 'indefinida')) {
      if (['andamento', 'agenda', 'documentos'].includes(intencao)) this.dados.pedidoInicial = intencao;
      this.estado = 'aguardando_identificador';
      return this.responder(M.pedirIdentificador());
    }
    if (this.estado === 'aguardando_tipo') {
      // Segunda mensagem ainda sem intenção clara: não insiste em respostas automáticas.
      return this.rotearPelaEquipe('Clarinha não identificou o pedido do cliente.', 'Identidade não confirmada.', 'Contatar o cliente para entender o pedido.', 'geral');
    }
    this.estado = 'aguardando_tipo';
    return this.responder(M.saudacao());
  }

  /** Triagem de quem quer contratar: uma pergunta curta por mensagem, sem orientação jurídica. */
  private async triagemLead(texto: string) {
    const lead: Lead = this.dados.lead ?? { falhas: 0 };
    this.dados.lead = lead;
    // Número do processo ou CPF no meio da triagem: é cliente, segue a identificação normal.
    const id = extrairIdentificador(texto);
    if (id && (id.tipo === 'processo' || id.tipo === 'cpf')) {
      this.dados.lead = undefined;
      this.estado = 'aguardando_identificador';
      return this.identificador(texto);
    }
    const pulou = respostaDePulo(texto);
    const falhou = async (repetir: string, proximo: () => Promise<void>) => {
      lead.falhas++;
      if (lead.falhas >= MAX_FALHAS_LEAD) return this.encaminharLead(MOTIVO_LEAD);
      return pulou ? proximo() : this.responder(repetir);
    };

    if (this.estado === 'lead_nome') {
      // Contou o assunto em vez do nome: anota e pede o nome mais uma vez.
      const area = pulou ? null : areaDoLead(texto);
      if (area && !lead.relato) {
        lead.area = area; lead.relato = minimizarTexto(texto);
        return this.responder(M.leadPedirNomeDepois());
      }
      const nome = pulou ? null : this.nomeDoLead(texto);
      if (nome) {
        lead.nome = nome;
        return this.leadPerguntarAssunto(nome);
      }
      return falhou(M.leadNomeNaoEntendido(), () => this.leadPerguntarAssunto());
    }

    if (this.estado === 'lead_assunto') {
      const util = !pulou && normalizarNome(texto).replace(/[^a-z]/g, '').length >= 4 && !NAO_NOME.test(normalizarNome(texto));
      if (util) {
        lead.relato = minimizarTexto(texto);
        lead.area = areaDoLead(texto) ?? lead.area ?? null;
        this.estado = 'lead_cidade';
        return this.responder(M.leadPedirCidade());
      }
      return falhou(M.leadAssuntoNaoEntendido(), async () => { this.estado = 'lead_cidade'; await this.responder(M.leadPedirCidade()); });
    }

    // lead_cidade: opcional; sem resposta útil, segue assim mesmo.
    lead.cidade = pulou ? null : this.cidadeDoLead(texto);
    return this.encaminharLead(MOTIVO_LEAD);
  }

  private async leadPerguntarAssunto(nome?: string) {
    // Assunto já contado na primeira mensagem: não pergunta de novo.
    if (this.dados.lead?.relato) { this.estado = 'lead_cidade'; return this.responder(M.leadPedirCidade()); }
    this.estado = 'lead_assunto';
    const primeiro = nome?.split(/\s+/)[0];
    const comNome = primeiro && /^[A-Za-zÀ-ÿ'-]{2,20}$/.test(primeiro) ? M.leadPedirAssunto(primeiro) : null;
    return this.responder(comNome && validarMensagemCliente(comNome).ok ? comNome : M.leadPedirAssunto());
  }

  private nomeDoLead(texto: string): string | null {
    const completo = extrairNome(texto);
    if (completo) return completo.slice(0, 80);
    // Só o primeiro nome: aceita, para não travar a conversa.
    const t = texto.trim().replace(/^(meu nome [eé]|me chamo|sou (o|a)|sou)\s+/i, '').replace(/[.!]+$/, '').trim();
    if (/^[A-Za-zÀ-ÿ'-]{2,30}$/.test(t) && !NAO_NOME.test(normalizarNome(t))) return t;
    return null;
  }

  private cidadeDoLead(texto: string): string | null {
    const t = texto.trim().replace(/^(eu )?(moro|resido|sou|estou|fico)( aqui)? (em|de|no|na)\s+/i, '').replace(/^(em|de)\s+/i, '').replace(/[.!]+$/, '').trim();
    if (!/[A-Za-zÀ-ÿ]{2}/.test(t) || /\d{4}/.test(t)) return null;
    return minimizarTexto(t).slice(0, 60);
  }

  /** Fim da triagem: Comercial com o resumo do que o interessado contou. A mensagem ao cliente é a do encaminhamento. */
  private async encaminharLead(motivo: string) {
    const lead = this.dados.lead ?? { falhas: 0 };
    const relato = lead.relato ? lead.relato.replace(/\s+/g, ' ').trim() : '';
    const relatoCurto = relato.length > 300 ? relato.slice(0, 299) + '…' : relato;
    const resumo = [
      'Contatar o interessado pelo WhatsApp do Comercial.',
      `Nome informado: ${lead.nome ?? 'não informado'}.`,
      `Área provável: ${lead.area ?? 'não identificada'}.`,
      `Cidade: ${lead.cidade ?? 'não informada'}.`,
      `Relato: ${relatoCurto ? `"${relatoCurto}"` : 'não informado'}.`,
    ].join(' ');
    this.dados.lead = undefined;
    return this.encaminhar(motivo, 'Não se aplica: novo atendimento, sem consulta de processo.', resumo, 'comercial', {
      setorId: null, rota: 'comercial', nomeExibicao: lead.nome ? `${lead.nome} (informado pelo interessado, não confirmado)` : undefined,
    });
  }

  private async identificador(texto: string) {
    const id = extrairIdentificador(texto);
    if (!id && this.dados.pediuProcesso) {
      // Pediu o número do processo e o cliente não tem: segue como cadastro não localizado / homônimo.
      const ambiguo = this.dados.pediuProcesso === 'ambiguo';
      this.dados.verificacaoPendente = ambiguo
        ? 'Busca por nome completo encontrou mais de um cadastro (possível homônimo) e o cliente não informou o número do processo. Identidade não confirmada.'
        : `Busca por nome completo (${this.dados.nomeInformado ?? ''}) sem correspondência e sem número do processo. Identidade não confirmada.`;
      this.dados.pediuProcesso = undefined;
      if (ambiguo) return this.rotearPelaEquipe('Cadastro ambíguo: não foi possível identificar o cliente com segurança.', this.dados.verificacaoPendente, 'Identificar o cliente correto e contatar pelo WhatsApp do setor.', 'cadastro');
      await this.responder(M.cadastroNaoLocalizado());
      return this.rotearPelaEquipe('Cliente não conseguiu consultar o andamento.', this.dados.verificacaoPendente,
        'Conferir o cadastro no Astrea, corrigir se necessário e contatar o cliente pelo WhatsApp do setor.', 'cadastro');
    }
    if (!id) {
      this.tentativas++;
      if (this.tentativas >= this.op.max_tentativas_verificacao) {
        return this.rotearPelaEquipe('Cliente não conseguiu informar um identificador.', 'Identidade não confirmada.', 'Contatar o cliente e conferir o cadastro.', 'identificacao');
      }
      return this.responder(M.identificadorNaoEntendido());
    }
    const mascarado = id.tipo === 'cpf' ? `***.***.***-${id.valor.slice(-2)}` : id.tipo === 'nome' ? id.valor : id.valor.replace(/^(\d{4})\d+(\d{4})$/, '$1…$2');
    this.dados.identificador = { tipo: id.tipo, mascarado };
    // Nome e CPF na mesma mensagem: busca pelo nome e já leva o CPF para a conferência.
    const cpfJunto = id.tipo === 'cpf' ? id.valor : null;
    const nomeJunto = cpfJunto ? extrairNome(texto.replace(/\d{3}\.?\d{3}\.?\d{3}-?\d{2}/, ' ').replace(/\b(cpf|e|meu)\b[:,]?/gi, ' ').replace(/\s+/g, ' ')) : null;
    let r = await buscar(this.c, this.amb.pimentaCpf, nomeJunto ? { tipo: 'nome', valor: nomeJunto } : id);
    // CPF que o Astrea não tem: se for o CPF do contato do CRM deste celular, busca o cliente pelo nome desse contato.
    if (!nomeJunto && cpfJunto && r.estado === 'nenhum' && this.m.contatoCrm?.cpf === cpfJunto && this.m.contatoCrm.nome) {
      r = await buscar(this.c, this.amb.pimentaCpf, { tipo: 'nome', valor: this.m.contatoCrm.nome });
    }
    if (r.estado === 'indisponivel' || r.estado === 'sincronizacao_incompleta') {
      await alertar(this.c, 'busca_sem_base', 'critico',
        r.estado === 'indisponivel' ? 'Busca de cliente sem base disponível (API ou sincronização indisponível).' : 'Busca de cliente durante sincronização incompleta.', this.telefone);
      this.dados.verificacaoPendente = `Busca por ${r.campo} não concluída: ${r.estado === 'indisponivel' ? 'base indisponível' : 'sincronização incompleta'}. Nenhuma conclusão sobre a existência do processo.`;
      return this.rotearPelaEquipe('Falha técnica na consulta do cadastro.', this.dados.verificacaoPendente, 'Consultar o caso no Astrea e retornar ao cliente.', 'identificacao');
    }
    // Nome não achado (ou mais de um cliente com o mesmo nome): pede o número do processo antes de desistir.
    const porNome = id.tipo === 'nome' || !!nomeJunto;
    if (porNome && (r.estado === 'nenhum' || r.estado === 'ambiguo') && !this.dados.pediuProcesso) {
      this.dados.pediuProcesso = r.estado;
      this.dados.nomeInformado = nomeJunto ?? id.valor;
      if (cpfJunto) this.dados.cpfNovo = { hash: hashCpf(cpfJunto, this.amb.pimentaCpf), final: cpfJunto.slice(-2) };
      this.estado = 'aguardando_identificador';
      return this.responder(r.estado === 'nenhum' ? M.nomeNaoEncontradoPedirProcesso() : M.homonimoPedirProcesso());
    }
    if (r.estado === 'nenhum') {
      this.dados.verificacaoPendente = `Busca por ${r.campo} (${mascarado}) sem correspondência. Identidade não confirmada.`;
      await this.responder(M.cadastroNaoLocalizado());
      return this.rotearPelaEquipe('Cliente não conseguiu consultar o andamento.', this.dados.verificacaoPendente,
        'Conferir o cadastro no Astrea, corrigir se necessário e contatar o cliente pelo WhatsApp do setor.', 'cadastro');
    }
    if (r.estado === 'ambiguo') {
      this.dados.verificacaoPendente = `Busca por ${r.campo} encontrou mais de um cadastro (possível homônimo). Identidade não confirmada.`;
      return this.rotearPelaEquipe('Cadastro ambíguo: não foi possível identificar o cliente com segurança.', this.dados.verificacaoPendente,
        'Identificar o cliente correto e contatar pelo WhatsApp do setor.', 'cadastro');
    }
    this.dados.rotaCaso = await rotaDoCaso(this.c, r.clienteId!, r.processoId ?? null);
    const tel = await telefoneConfere(this.c, r.clienteId!, this.telefone);
    if (tel !== 'confere') {
      // Celular sem vínculo, ou outro celular do cliente (o Astrea não tem celular nem CPF): nome completo + número do processo, ou CPF conferível.
      // Regra do escritório (18/12/2026): nome completo + CPF; sem achar pelo nome, o número do processo.
      const temNome = id.tipo === 'nome' || !!nomeJunto
        || (!!this.dados.nomeInformado && await conferirResposta(this.c, this.amb.pimentaCpf, r.clienteId!, 'nome', this.dados.nomeInformado));
      const temProcesso = id.tipo === 'processo' || id.tipo === 'referencia_admin';
      let temCpf = false;
      if (cpfJunto) {
        const cpf = await conferirCpf(this.c, this.amb.pimentaCpf, r.clienteId!, cpfJunto, this.m.contatoCrm ?? null);
        if (cpf.resultado === 'diverge') {
          this.dados.verificacaoPendente = 'CPF informado não confere com o cadastro. Nenhum dado revelado.';
          return this.rotearPelaEquipe('Divergência nas informações de identificação.', this.dados.verificacaoPendente, 'Confirmar a identidade do cliente.', 'cadastro');
        }
        temCpf = true;
        if (cpf.resultado === 'confere') this.dados.cpfCrm = cpf.fonte === 'crm';
        else this.dados.cpfNovo = { hash: hashCpf(cpfJunto, this.amb.pimentaCpf), final: cpfJunto.slice(-2) };
      } else if (this.dados.cpfNovo) {
        const cl = (await this.c.query('SELECT cpf_hash FROM clientes WHERE id=$1', [r.clienteId])).rows[0];
        temCpf = !cl?.cpf_hash || cl.cpf_hash === this.dados.cpfNovo.hash;
        if (!temCpf) this.dados.cpfNovo = undefined;
      }
      const segundo: 'processo' | 'cpf' | null = temCpf ? 'cpf' : temProcesso ? 'processo' : null;
      if (temCpf && temProcesso && !temNome) {
        // CPF + número do processo também confirmam (nome digitado diferente do cadastro).
        this.dados = { ...this.dados, candidato: r.clienteId, usados: ['processo', 'cpf'], modo: 'sem_vinculo', faltam: [], origem: r.processoId ? `processo:${r.processoId}` : 'busca' };
        return this.verificando('', true);
      }
      const usados = [...(temNome ? ['nome'] : []), ...(segundo ? [segundo] : [])];
      let faltam: ('nome' | 'segundo')[] = [...(temNome ? [] : ['nome' as const]), ...(segundo ? [] : ['segundo' as const])];
      // Nome não bateu com o cadastro, mas veio o número do processo: confirma com o CPF (processo + CPF).
      if (!temNome && temProcesso && !temCpf && this.dados.nomeInformado) faltam = ['segundo'];
      this.dados = { ...this.dados, candidato: r.clienteId, usados, modo: 'sem_vinculo', faltam, origem: r.processoId ? `processo:${r.processoId}` : 'busca' };
      if (!faltam.length) return this.verificando('', true);
      this.estado = 'verificando';
      this.dados.pedido = faltam[0];
      return this.responder(faltam[0] === 'nome' ? M.pedirNomeCompleto() : M.pedirCpf());
    }
    const usados = [id.tipo === 'nome' ? 'nome' : id.tipo === 'cpf' ? 'cpf' : 'processo', 'telefone'];
    const prox = await proximaVerificacao(this.c, r.clienteId!, usados);
    if (!prox) {
      this.dados.verificacaoPendente = 'Faltam dados independentes para verificação segura. Nenhum dado revelado.';
      return this.rotearPelaEquipe('Faltam dados para verificação segura.', this.dados.verificacaoPendente, 'Confirmar a identidade do cliente.', 'cadastro');
    }
    this.estado = 'verificando';
    this.dados = { ...this.dados, candidato: r.clienteId, usados, pedido: prox, origem: r.processoId ? `processo:${r.processoId}` : 'busca' };
    return this.responder(prox === 'nome' ? M.pedirNomeCompleto() : M.pedirCpf());
  }

  private async verificando(texto: string, jaConferido = false) {
    const cand = this.dados.candidato;
    const pedido = this.dados.pedido;
    if (!cand || (!pedido && !jaConferido)) { this.estado = 'aguardando_identificador'; return this.responder(M.pedirIdentificador()); }
    if (!jaConferido && this.dados.modo === 'sem_vinculo') {
      let ok = false;
      let tipoOk: 'nome' | 'processo' | 'cpf' = 'nome';
      if (pedido === 'nome') ok = await conferirResposta(this.c, this.amb.pimentaCpf, cand, 'nome', texto);
      else {
        const pid = (this.dados.usados ?? []).includes('processo') ? null : await processoDoCliente(this.c, cand, texto);
        if (pid) { ok = true; tipoOk = 'processo'; this.dados.origem = `processo:${pid}`; }
        else {
          const cpf = cpfValido(apenasDigitos(texto)) ? await conferirCpf(this.c, this.amb.pimentaCpf, cand, texto, this.m.contatoCrm ?? null) : null;
          if (cpf?.resultado === 'confere') { ok = true; tipoOk = 'cpf'; this.dados.cpfCrm = cpf.fonte === 'crm'; }
          // O Astrea não guarda CPF: o primeiro CPF válido informado é aceito e fica gravado (só o hash) para as próximas vezes.
          else if (cpf?.resultado === 'sem_referencia') {
            ok = true; tipoOk = 'cpf';
            const d = apenasDigitos(texto).slice(-11);
            this.dados.cpfNovo = { hash: hashCpf(d, this.amb.pimentaCpf), final: d.slice(-2) };
          }
        }
      }
      if (!ok) {
        this.tentativas++;
        if (this.tentativas >= this.op.max_tentativas_verificacao) {
          this.dados.verificacaoPendente = 'Nome completo ou número do processo não conferiu após o limite de tentativas. Nenhum dado revelado.';
          this.dados.candidato = undefined; this.dados.modo = undefined; this.dados.faltam = undefined;
          return this.rotearPelaEquipe('Divergência nas informações de identificação.', this.dados.verificacaoPendente, 'Confirmar a identidade do cliente.', 'cadastro');
        }
        return this.responder(pedido === 'nome' ? 'Não consegui confirmar. Você pode enviar seu nome completo, como está no cadastro?' : M.cpfNaoConferiu());
      }
      this.dados.usados = [...(this.dados.usados ?? []), tipoOk];
      this.dados.faltam = (this.dados.faltam ?? []).filter((x) => x !== pedido);
      if (this.dados.faltam.length) {
        this.dados.pedido = this.dados.faltam[0];
        return this.responder(this.dados.pedido === 'nome' ? M.pedirNomeCompleto() : M.pedirCpf());
      }
      jaConferido = true;
    }
    if (jaConferido) {
      // CPF conferido no contato do CRM: guarda o vínculo do celular. Processo + nome vale só para esta conversa.
      if (this.dados.cpfCrm) await salvarVinculoCrm(this.c, this.amb.pimentaCpf, cand, this.telefone, this.m.contatoCrm?.cpf ?? null);
      if (this.dados.cpfNovo) {
        await this.c.query(`UPDATE clientes SET cpf_hash=coalesce(cpf_hash,$2), cpf_final=coalesce(cpf_final,$3) WHERE id=$1`, [cand, this.dados.cpfNovo.hash, this.dados.cpfNovo.final]);
      }
      this.dados.modo = undefined; this.dados.faltam = undefined; this.dados.cpfCrm = undefined;
      this.dados.cpfNovo = undefined; this.dados.nomeInformado = undefined; this.dados.pediuProcesso = undefined;
      return this.identidadeConfirmada(cand, 'sem_vinculo');
    }
    // Verificação vinda de aviso de evento: confere também o telefone.
    if (this.dados.origem === 'evento' && (await telefoneConfere(this.c, cand, this.telefone)) !== 'confere') {
      this.dados.verificacaoPendente = 'Telefone não confere com o cadastro.';
      return this.rotearPelaEquipe('Telefone divergente.', this.dados.verificacaoPendente, 'Confirmar a identidade.', 'cadastro');
    }
    const ok = await conferirResposta(this.c, this.amb.pimentaCpf, cand, pedido as 'nome' | 'cpf', texto);
    if (!ok) {
      this.tentativas++;
      if (this.tentativas >= this.op.max_tentativas_verificacao) {
        this.dados.verificacaoPendente = 'Informação de confirmação não conferiu após o limite de tentativas. Nenhum dado revelado.';
        this.dados.candidato = undefined;
        return this.rotearPelaEquipe('Divergência nas informações de identificação.', this.dados.verificacaoPendente, 'Confirmar a identidade do cliente.', 'cadastro');
      }
      return this.responder(pedido === 'nome' ? 'Não consegui confirmar. Você pode enviar seu nome completo, como está no cadastro?' : 'Não consegui confirmar. Você pode enviar o CPF novamente?');
    }
    return this.identidadeConfirmada(cand, pedido!);
  }

  private async identidadeConfirmada(cand: string, pedido: string) {
    this.clienteId = cand;
    this.confirmadoEm = new Date();
    this.tentativas = 0;
    this.dados.verificacaoPendente = undefined;
    await this.c.query('UPDATE clientes SET identidade_confirmada_em=now() WHERE id=$1', [cand]);
    await auditar(this.c, 'sistema', 'identidade_confirmada', 'cliente', cand, { usados: [...(this.dados.usados ?? []), pedido] });
    const origem = this.dados.origem ?? '';
    this.dados.candidato = undefined; this.dados.pedido = undefined;
    if (origem === 'evento') {
      this.estado = 'confirmado';
      await this.responder(M.recebimentoConfirmado());
      await liberarAvisosPendentes(this.c, this.amb, this.op, cand);
      return;
    }
    if (origem.startsWith('processo:')) {
      this.processoId = origem.slice(9);
      return this.confirmadoComProcesso();
    }
    const procs = (await this.c.query('SELECT processo_id FROM processo_clientes WHERE cliente_id=$1', [cand])).rows;
    if (procs.length === 1) {
      this.processoId = procs[0].processo_id;
      return this.confirmadoComProcesso();
    }
    if (!procs.length) {
      return this.encaminhar('Cliente confirmado sem processo vinculado na base.', this.verificacaoTexto(), 'Conferir vínculos no Astrea.', 'cadastro');
    }
    this.estado = 'escolhendo_processo';
    return this.responder(M.pedirReferenciaProcesso());
  }

  private async escolherProcesso(texto: string) {
    const d = apenasDigitos(texto);
    const cnj = numeroCnj(texto);
    const r = (await this.c.query(
      `SELECT p.id FROM processos p JOIN processo_clientes pc ON pc.processo_id=p.id
       WHERE pc.cliente_id=$1 AND (p.numero=$2 OR $3 = ANY(p.referencias_admin))`,
      [this.clienteId, cnj ?? '-', d || '-'],
    )).rows;
    if (r.length === 1) {
      this.processoId = r[0].id;
      return this.confirmadoComProcesso();
    }
    this.tentativas++;
    if (this.tentativas >= this.op.max_tentativas_verificacao) {
      return this.encaminhar('Cliente com mais de um caso não indicou a referência.', this.verificacaoTexto(), 'Identificar o caso e contatar o cliente.', 'multiplos_casos');
    }
    return this.responder(M.pedirReferenciaProcesso());
  }

  private async equipe(texto: string) {
    const informada = equipeInformada(texto);
    // Número do processo ou CPF no lugar da equipe: é um identificador, não "não sei a equipe".
    const id = informada ? null : extrairIdentificador(texto);
    if (id && id.tipo !== 'nome') {
      this.dados.motivoPendente = undefined;
      this.estado = 'aguardando_identificador';
      return this.identificador(texto);
    }
    const rota = informada ?? 'triagem';
    this.dados.equipe = rota;
    const pend = this.dados.motivoPendente ? JSON.parse(this.dados.motivoPendente) : null;
    this.dados.motivoPendente = undefined;
    if (!pend) { this.estado = 'inicio'; return this.inicio(texto); }
    return this.encaminhar(pend.motivo, pend.verificacao, pend.proximoPasso, pend.assunto, { setorId: null, rota });
  }

  private async confirmado(texto: string) {
    if (!this.confirmadoEm || !this.clienteId) { this.estado = 'aguardando_identificador'; return this.responder(M.pedirIdentificador()); }
    const intencao = this.m.temMidia ? 'documento_enviado' : classificarIntencao(texto);
    if (!this.processoId && intencao !== 'nova_consulta') { this.estado = 'escolhendo_processo'; return this.responder(M.pedirReferenciaProcesso()); }
    return this.atender(intencao);
  }

  /** Depois de confirmar: se o cliente já tinha pedido o andamento (ou agenda/documentos), responde direto. */
  private async confirmadoComProcesso() {
    this.estado = 'confirmado';
    const pedido = this.dados.pedidoInicial;
    this.dados.pedidoInicial = undefined;
    if (!pedido) return this.responder(M.confirmado());
    await this.responder(M.cadastroConfirmado());
    return this.atender(pedido);
  }

  private async atender(intencao: string) {
    switch (intencao) {
      case 'andamento': {
        const ult = this.dados.ultimoInformado?.[this.processoId!] ?? null;
        const d = await decidirAndamento(this.c, this.op, this.processoId!, ult);
        if (d.tipo === 'responder') {
          if (d.andamentoId) this.dados.ultimoInformado = { ...(this.dados.ultimoInformado ?? {}), [this.processoId!]: d.andamentoId };
          return this.responder(d.texto, 'resposta_merito');
        }
        if (d.tipo === 'agenda') return this.agenda();
        return this.encaminhar(d.motivo, this.verificacaoTexto(), d.proximoPasso, `andamento:${this.processoId}`, d.fase ? { textoAntes: d.fase } : {});
      }
      case 'agenda':
        return this.agenda();
      case 'documentos': {
        const docs = (await this.c.query(
          `SELECT documento FROM pedidos_documentos WHERE processo_id=$1 AND status='solicitado'`, [this.processoId],
        )).rows;
        if (!docs.length) return this.responder(M.semDocumentoPendente(), 'resposta_merito');
        return this.responder(M.pedidoDocumento(docs.map((x: { documento: string }) => x.documento).join(', '), this.op.canal_documentos), 'resposta_merito');
      }
      case 'documento_enviado': {
        await registrarRecebimento(this.c, this.amb, this.op, this.processoId!, this.cv.id);
        return this.responder(M.documentoRecebido());
      }
      case 'confirmacao': {
        const n = await registrarConfirmacaoRecebimento(this.c, this.clienteId!);
        if (n) return this.responder(M.recebimentoConfirmado());
        return this.responder('Certo. Posso ajudar com o andamento do processo, audiências ou perícias e documentos pendentes.');
      }
      case 'nova_consulta': {
        const procs = (await this.c.query('SELECT processo_id FROM processo_clientes WHERE cliente_id=$1', [this.clienteId])).rows;
        this.processoId = procs.length === 1 ? procs[0].processo_id : null;
        this.estado = procs.length === 1 ? 'confirmado' : 'escolhendo_processo';
        return this.responder(procs.length === 1 ? M.confirmado() : M.pedirReferenciaProcesso());
      }
      default:
        return this.encaminhar('Clarinha não sabe como proceder com o pedido.', this.verificacaoTexto(), 'Contatar o cliente pelo WhatsApp do setor.', `geral:${this.processoId}`);
    }
  }

  private async agenda() {
    const t = await respostaAgenda(this.c, this.amb, this.processoId!);
    if (!t) return this.encaminhar('Compromisso com informação essencial ausente.', this.verificacaoTexto(), 'Conferir local, horário e modalidade e avisar o cliente.', `agenda:${this.processoId}`);
    return this.responder(t, 'resposta_merito');
  }
}
