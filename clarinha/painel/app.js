// Painel da Clarinha. Sem bibliotecas externas; todo texto vindo do servidor entra como textContent.
'use strict';

let EU = null;

function h(tag, attrs, ...filhos) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const f of filhos.flat()) if (f !== null && f !== undefined && f !== false) el.append(f instanceof Node ? f : String(f));
  return el;
}

async function api(metodo, url, corpo) {
  const r = await fetch(url, {
    method: metodo,
    headers: { 'content-type': 'application/json', ...(EU ? { 'x-csrf': EU.csrf } : {}) },
    body: corpo === undefined ? undefined : JSON.stringify(corpo),
  });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) { mostrarSemSessao(j.erro); throw new Error(j.erro); }
  if (!r.ok) throw new Error(j.erro || `Erro ${r.status}`);
  return j;
}

const dt = (s) => (s ? new Date(s).toLocaleString('pt-BR', { timeZone: 'America/Campo_Grande' }) : '—');
const chip = (txt, tipo) => h('span', { class: 'chip ' + (tipo || '') }, txt);
const tabela = (cab, linhas) => h('table', {}, h('thead', {}, h('tr', {}, cab.map((c) => h('th', {}, c)))), h('tbody', {}, linhas));
const acao = (rotulo, fn, cls) => h('button', { class: cls || 'secundario', onclick: async (e) => { e.target.disabled = true; try { const msg = await fn(); await render(); if (typeof msg === 'string' || msg instanceof Node) document.getElementById('conteudo')?.prepend(h('div', { class: 'aviso' }, msg)); } catch (err) { alerta(err.message); } finally { e.target.disabled = false; } } }, rotulo);

function alerta(msg) {
  const c = document.getElementById('conteudo');
  c.prepend(h('div', { class: 'erro' }, msg));
}

function mostrarSemSessao(msg) {
  document.getElementById('abas').replaceChildren();
  document.getElementById('conteudo').replaceChildren(h('div', { class: 'aviso' },
    msg || 'Sessão encerrada.', h('br'), 'Abra o painel pelo launcher (Clarinha.exe → Abrir painel) para gerar um ingresso descartável.'));
}

const STATUS_FILA = { previa: ['Prévia (Dry Run)', 'pend'], pendente: ['Pendente', 'pend'], aceito: ['Aceito pelo provedor', 'ok'], entregue: ['Entregue (não significa lido)', 'ok'],
  falha: ['Falha, vai repetir', 'ruim'], esgotada: ['Falha, tentativas esgotadas', 'ruim'], cancelado: ['Cancelado', ''], bloqueado: ['Bloqueado', 'ruim'] };
const statusFila = (s) => chip(...(STATUS_FILA[s] || [s, '']));

// ---------------------------------------------------------------- abas
const ABAS = [
  ['visao', 'Visão geral'], ['controles', 'Controles'], ['simulador', 'Simulador'], ['protocolos', 'Protocolos de retorno'],
  ['revisao', 'Revisão humana'], ['falhas', 'Falhas e alertas'], ['agenda', 'Agenda'], ['documentos', 'Documentos'],
  ['clientes', 'Clientes'], ['processos', 'Processos'], ['conversas', 'Conversas'], ['setores', 'Setores e rotas'],
  ['conexoes', 'Conexões e sincronização'], ['auditoria', 'Auditoria'],
];
let aba = location.hash.slice(1) || 'visao';

async function render() {
  const nav = document.getElementById('abas');
  nav.replaceChildren(...ABAS.map(([id, nome]) => h('button', { class: id === aba ? 'ativa' : '', onclick: () => { aba = id; location.hash = id; render(); } }, nome)));
  const c = document.getElementById('conteudo');
  try {
    const visao = await api('GET', '/api/visao');
    faixa(visao);
    c.replaceChildren(...[].concat(await TELAS[aba](visao)));
  } catch (e) {
    if (!/Sess|ingresso|Entre/.test(e.message)) c.replaceChildren(h('div', { class: 'erro' }, e.message));
  }
}

function faixa(v) {
  const op = v.operacao;
  const f = document.getElementById('faixa-modo');
  f.replaceChildren(...[
    op.dry_run ? h('span', { class: 'selo seguro' }, 'DRY RUN LIGADO — nada é enviado') : h('span', { class: 'selo alerta' }, 'Dry Run desligado'),
    h('span', { class: 'selo' }, op.autonomo ? 'Autônomo ligado' : 'Autônomo desligado'),
    op.parada_emergencia ? h('span', { class: 'selo alerta' }, 'PARADA DE EMERGÊNCIA') : null,
    v.saida_real_parada ? h('span', { class: 'selo' }, 'Saída real parada: ' + v.saida_real_parada) : null,
  ].filter(Boolean));
}

const TELAS = {};

TELAS.visao = async (v) => {
  const k = v.contagens;
  const s = v.sincronizacao;
  const cart = (n, r) => h('div', { class: 'cartao' }, h('div', { class: 'num' }, String(n)), h('div', { class: 'rot' }, r));
  return [
    h('h2', {}, 'Visão geral'),
    h('div', { class: 'grade' },
      cart(k.protocolos_abertos, 'protocolos aguardando o setor'), cart(k.pendencias_altas, 'pendências prioritárias'),
      cart(k.pendencias, 'pendências abertas'), cart(k.alertas, 'alertas abertos'), cart(k.falhas_envio, 'falhas de envio'),
      cart(k.previas, 'prévias geradas em Dry Run'), cart(k.processos, 'processos na base'), cart(k.clientes, 'clientes na base')),
    h('h3', {}, 'Supervisor'),
    cartaoSupervisor(v.supervisor),
    h('h3', {}, 'Sincronização'),
    s ? h('div', { class: 'cartao' },
      h('div', {}, `Última execução: ${s.tipo}, ${s.status}, etapa "${s.etapa}", ${s.paginas} página(s) concluída(s). Última atividade ${dt(s.ultima_atividade)}.`),
      h('div', {}, 'Contagem real por área: ', Object.entries(s.contagens || {}).map(([a, n]) => chip(`${a}: ${n}`))),
      h('div', {}, `Última sincronização concluída: ${dt(s.ultima_concluida)}`),
      s.erro ? h('div', { class: 'erro' }, 'Erro: ' + s.erro) : null)
      : h('div', { class: 'aviso' }, 'Nenhuma sincronização executada ainda.'),
    h('h3', {}, 'Disponibilidade'),
    h('div', { class: 'aviso' }, `Último sinal de vida do serviço: ${dt(v.conexoes.ultimo_batimento)}. `,
      'Um computador desligado, suspenso ou sem internet não garante aviso no mesmo dia: atrasos aparecem como alerta quando o serviço volta.'),
  ];
};

function cartaoSupervisor(sup) {
  if (!sup || !sup.ultima_execucao) return h('div', { class: 'aviso' }, 'O supervisor ainda não rodou desde a instalação.');
  const quando = `Última verificação: ${dt(sup.ultima_execucao)}.`;
  if (!sup.achados.length) return h('div', { class: 'cartao' }, chip('Tudo certo', 'ok'), ' ', quando);
  return h('div', { class: 'cartao' }, h('div', {}, quando),
    h('ul', {}, sup.achados.map((a) => h('li', {}, chip(a.gravidade === 'critico' ? 'Crítico' : 'Atenção', a.gravidade === 'critico' ? 'ruim' : 'pend'), ' ', a.texto))));
}

TELAS.controles = async (v) => {
  const op = v.operacao;
  const conf = h('input', { placeholder: 'AUTORIZADO PELO ESCRITORIO', size: 32 });
  return [
    h('h2', {}, 'Controles de operação'),
    h('div', { class: 'cartao' },
      h('h3', {}, 'Parada de emergência'),
      h('p', {}, 'Bloqueia imediatamente qualquer envio, inclusive aos setores. Qualquer pessoa pode ativar; só administrador desativa.'),
      op.parada_emergencia ? acao('Desativar parada', () => api('POST', '/api/controle/parada', { ativa: false }))
        : acao('ATIVAR PARADA DE EMERGÊNCIA', () => api('POST', '/api/controle/parada', { ativa: true }), 'perigo')),
    h('div', { class: 'cartao' },
      h('h3', {}, 'Dry Run'),
      h('p', {}, 'Ligado na instalação e em todo reinício. Em Dry Run só são geradas prévias locais. Desligar exige administrador, envio real liberado no .env do computador, números validados e a frase de autorização expressa do escritório.'),
      op.dry_run ? h('div', { class: 'linha' }, conf, acao('Desligar Dry Run', () => api('POST', '/api/controle/dry-run', { ligado: false, confirmacao: conf.value }), 'perigo'))
        : acao('Ligar Dry Run', () => api('POST', '/api/controle/dry-run', { ligado: true }))),
    h('div', { class: 'cartao' },
      h('h3', {}, 'Modo autônomo'),
      h('p', {}, 'Desligado inicialmente. A saída real só acontece com Dry Run desligado E modo autônomo ligado.'),
      op.autonomo ? acao('Desligar modo autônomo', () => api('POST', '/api/controle/autonomo', { ligado: false }))
        : acao('Ligar modo autônomo', () => api('POST', '/api/controle/autonomo', { ligado: true }))),
    h('div', { class: 'cartao' },
      h('h3', {}, 'Opções'),
      h('p', {}, `Prazo para o setor assumir: ${op.prazo_assumir_min} min · Tentativas de verificação: ${op.max_tentativas_verificacao} · Expiração da confirmação: ${op.expiracao_confirmacao_min} min · Fonte desatualizada após ${op.fonte_desatualizada_horas} h · Evento próximo: ${op.horas_evento_proximo} h`),
      h('p', {}, `Lembretes extras (7/3/1 dias): ${op.lembretes_extras.d7 || op.lembretes_extras.d3 || op.lembretes_extras.d1 ? 'ligados' : 'desligados'} · IA externa: ${op.ia_externa ? 'ligada' : 'desligada'} · Áudios: ${op.audios ? 'ligados' : 'desligados'} · Relatórios por WhatsApp: ${op.relatorios_whatsapp ? 'ligados' : 'desligados'}`),
      h('p', {}, 'Canal para documentos: ' + op.canal_documentos),
      h('p', {}, 'Etiquetas do Astrea → setor: ', Object.entries(op.mapa_etiquetas || {}).map(([e, s]) => chip(`${e} → ${s}`)))),
  ];
};

TELAS.simulador = async (v) => {
  if (!v.operacao.dry_run) return h('div', { class: 'erro' }, 'O simulador só funciona com Dry Run ligado.');
  const tel = h('input', { value: '+5567900000001', size: 18 });
  const nome = h('input', { placeholder: 'nome do perfil (opcional)' });
  const txt = h('input', { placeholder: 'mensagem do cliente', size: 50 });
  const midia = h('input', { type: 'checkbox' });
  const chat = h('div', { class: 'chat' });
  const enviar = async () => {
    if (!txt.value.trim() && !midia.checked) return;
    chat.append(h('div', { class: 'bolha cliente' }, `${tel.value}: ${txt.value || '[arquivo]'}`));
    try {
      const r = await api('POST', '/api/simulador/mensagem', { telefone: tel.value, texto: txt.value, nome: nome.value || null, midia: midia.checked });
      if (r.ignorada) chat.append(h('div', { class: 'bolha sistema' }, 'Ignorada: ' + r.ignorada));
      for (const t of r.respostas) chat.append(h('div', { class: 'bolha clarinha' }, t));
      if (r.protocolo) chat.append(h('div', { class: 'bolha sistema' }, `Protocolo ${r.protocolo} registrado (prévias para cliente e setor na fila de Dry Run).`));
      chat.append(h('div', { class: 'bolha sistema' }, 'estado: ' + r.estado));
    } catch (e) { chat.append(h('div', { class: 'bolha sistema' }, 'Erro: ' + e.message)); }
    txt.value = ''; midia.checked = false; chat.scrollTop = chat.scrollHeight;
    await atualizarPrevias().catch(() => {});
  };
  txt.addEventListener('keydown', (e) => { if (e.key === 'Enter') enviar(); });
  const areaPrevias = h('div');
  const atualizarPrevias = async () => {
    const previas = await api('GET', '/api/previas');
    areaPrevias.replaceChildren(tabela(['Para', 'Finalidade', 'Status', 'Texto'], previas.map((p) => h('tr', {},
      h('td', {}, p.destinatario_tipo === 'setor' ? `Setor ${p.setor_id}` : `Cliente ${p.destinatario_e164}`), h('td', {}, p.finalidade),
      h('td', {}, statusFila(p.status), h('div', {}, p.motivo)), h('td', {}, h('pre', { class: 'pre' }, p.texto))))));
  };
  await atualizarPrevias();
  const procs = await api('GET', '/api/processos');
  const selProc = () => h('select', {}, procs.map((p) => h('option', { value: p.id }, `${p.numero || p.assunto} — ${p.clientes || ''}`)));
  const pAnd = selProc(), tAnd = h('textarea', { placeholder: 'Texto fictício da publicação' });
  const pEv = selProc(), tipoEv = h('select', {}, h('option', { value: 'audiencia' }, 'Audiência'), h('option', { value: 'pericia' }, 'Perícia'));
  const dataEv = h('input', { type: 'datetime-local' }), localEv = h('input', { placeholder: 'local' }), modEv = h('input', { placeholder: 'modalidade (presencial/online)' });
  const idEv = h('input', { placeholder: 'id do evento (repita para alterar/cancelar)' }), stEv = h('select', {}, h('option', { value: 'agendado' }, 'agendado'), h('option', { value: 'cancelado' }, 'cancelado'));
  const saida = h('pre', { class: 'pre' });
  return [
    h('h2', {}, 'Simulador (transporte fictício, sem conexões externas)'),
    h('p', {}, 'Telefones fictícios da massa de teste: +5567900000001 (Maria, trabalhista), …02 (João, cível), …03 (Ana, previdenciário), …04 (Pedro, INSS adm.), …05 (José, homônimo), …06 (Carla, dois casos).'),
    h('div', { class: 'duas' },
      h('div', {}, h('div', { class: 'linha' }, 'Telefone', tel, nome), chat, h('div', { class: 'linha' }, txt, h('label', {}, midia, ' enviar arquivo'), h('button', { onclick: enviar }, 'Enviar'))),
      h('div', {}, h('h3', {}, 'Prévias geradas (nada foi enviado)'), areaPrevias)),
    h('h3', {}, 'Simular publicação / andamento'),
    h('div', { class: 'linha' }, pAnd), tAnd,
    acao('Processar publicação', async () => { saida.textContent = JSON.stringify(await api('POST', '/api/simulador/andamento', { processo_id: pAnd.value, texto: tAnd.value }), null, 2); }),
    h('h3', {}, 'Simular audiência ou perícia'),
    h('div', { class: 'linha' }, pEv, tipoEv, dataEv, localEv, modEv, idEv, stEv),
    acao('Processar compromisso', async () => {
      saida.textContent = JSON.stringify(await api('POST', '/api/simulador/evento', {
        processo_id: pEv.value, tipo: tipoEv.value, data_hora: dataEv.value ? new Date(dataEv.value).toISOString() : null, local: localEv.value, modalidade: modEv.value, origem_id: idEv.value, status: stEv.value,
      }), null, 2);
    }),
    saida,
  ];
};

TELAS.protocolos = async () => {
  const lista = await api('GET', '/api/protocolos');
  const { setores } = await api('GET', '/api/setores');
  return [h('h2', {}, 'Protocolos de retorno'),
    h('p', {}, 'Aviso ao cliente, notificação ao setor e atendimento assumido são acompanhados separadamente. Entregue não significa lido nem atendido.'),
    tabela(['Nº', 'Cliente / retorno', 'Setor', 'Motivo e verificação', 'Mensagens', 'Estado', 'Ações'], lista.map((p) => {
      const sel = h('select', {}, setores.filter((s) => !s.e_clarinha && s.whatsapp_e164).map((s) => h('option', { value: s.id }, s.nome)));
      return h('tr', { class: p.prioridade === 'alta' ? 'alta' : '' },
        h('td', {}, String(p.numero), h('div', {}, dt(p.criado))),
        h('td', {}, p.nome_exibicao, h('div', {}, p.telefone_e164)),
        h('td', {}, p.setor_id || chip('sem destino', 'ruim')),
        h('td', {}, p.motivo, h('div', { class: 'rot' }, p.verificacao), (p.acrescimos || []).length ? h('div', {}, `+${p.acrescimos.length} mensagem(ns) acrescentada(s)`) : null),
        h('td', {}, (p.mensagens || []).map((m) => h('div', {}, `${m.para === 'cliente' ? 'Cliente' : 'Setor'}: `, statusFila(m.status), m.erro ? ` ${m.erro}` : ''))),
        h('td', {}, chip(p.estado, p.estado === 'assumido' || p.estado === 'resolvido' ? 'ok' : 'pend'), p.assumido_por ? h('div', {}, 'por ' + p.assumido_por) : null, p.alerta_prazo_em ? chip('prazo estourado', 'ruim') : null),
        h('td', {},
          p.estado === 'pendente_triagem' ? h('div', { class: 'linha' }, sel, acao('Definir setor', () => api('POST', `/api/protocolos/${p.id}/setor`, { setor_id: sel.value }))) : null,
          ['aberto', 'pendente_triagem'].includes(p.estado) ? acao('Assumir', () => api('POST', `/api/protocolos/${p.id}/assumir`)) : null,
          p.estado !== 'resolvido' ? acao('Resolver', () => api('POST', `/api/protocolos/${p.id}/resolver`)) : null,
          (p.mensagens || []).some((m) => ['falha', 'esgotada'].includes(m.status)) ? acao('Repetir só a que falhou', () => api('POST', `/api/protocolos/${p.id}/repetir`)) : null));
    }))];
};

TELAS.revisao = async () => {
  const l = await api('GET', '/api/pendencias');
  return [h('h2', {}, 'Revisão humana e pendências internas'),
    tabela(['Tipo', 'Descrição', 'Referência', 'Criada', 'Situação'], l.map((p) => h('tr', { class: p.prioridade === 'alta' && p.status === 'aberta' ? 'alta' : '' },
      h('td', {}, p.tipo, p.prioridade === 'alta' ? h('div', {}, chip('prioritária', 'ruim')) : null), h('td', {}, p.descricao), h('td', {}, p.referencia || ''), h('td', {}, dt(p.criado)),
      h('td', {}, p.status === 'aberta' ? acao('Marcar resolvida', () => api('POST', `/api/pendencias/${p.id}/resolver`)) : chip('resolvida', 'ok')))))];
};

TELAS.falhas = async () => {
  const al = await api('GET', '/api/alertas');
  const fl = (await api('GET', '/api/fila')).filter((f) => ['falha', 'esgotada', 'bloqueado', 'cancelado'].includes(f.status));
  return [h('h2', {}, 'Alertas'),
    tabela(['Severidade', 'Mensagem', 'Quando', ''], al.map((a) => h('tr', { class: a.severidade === 'critico' && !a.resolvido_em ? 'alta' : '' },
      h('td', {}, chip(a.severidade, a.severidade === 'critico' ? 'ruim' : 'pend')), h('td', {}, a.mensagem), h('td', {}, dt(a.criado)),
      h('td', {}, a.resolvido_em ? chip('resolvido', 'ok') : acao('Resolver', () => api('POST', `/api/alertas/${a.id}/resolver`)))))),
    h('h2', {}, 'Mensagens com falha, bloqueadas ou canceladas'),
    tabela(['Para', 'Finalidade', 'Status', 'Motivo / erro', 'Tentativas'], fl.map((f) => h('tr', {},
      h('td', {}, f.destinatario_tipo === 'setor' ? `Setor ${f.setor_id}` : `Cliente ${f.destinatario_e164}`), h('td', {}, f.finalidade), h('td', {}, statusFila(f.status)),
      h('td', {}, f.motivo, f.ultimo_erro ? h('div', {}, f.ultimo_erro) : null), h('td', {}, `${f.tentativas}/${f.max_tentativas}`))))];
};

TELAS.agenda = async () => {
  const l = await api('GET', '/api/agenda');
  return [h('h2', {}, 'Agenda: audiências e perícias'),
    tabela(['Evento', 'Data e hora', 'Local / modalidade', 'Fonte e detecção', 'Cliente', 'Situação'], l.map((e) => h('tr', { class: e.revisao_pendente ? 'alta' : '' },
      h('td', {}, e.tipo === 'audiencia' ? 'Audiência' : 'Perícia', h('div', {}, e.numero || ''), h('div', {}, 'versão ' + e.versao)),
      h('td', {}, dt(e.data_hora), h('div', {}, e.fuso)), h('td', {}, e.local || '—', h('div', {}, e.modalidade || '')),
      h('td', {}, e.fonte_registro, h('div', {}, 'detectado ' + dt(e.detectado_em)), h('div', {}, 'aviso ' + dt(e.aviso_enviado_em))),
      h('td', {}, chip(e.cliente_situacao, e.cliente_situacao === 'confirmado' ? 'ok' : 'pend')),
      h('td', {}, chip(e.status, e.status === 'cancelado' ? 'ruim' : ''), e.duplicado_de ? chip('duplicado') : null,
        e.revisao_pendente ? h('div', {}, chip('importado: revisar', 'pend'), acao('Liberar', () => api('POST', `/api/agenda/${e.id}/liberar`))) : null))))];
};

TELAS.documentos = async () => {
  const l = await api('GET', '/api/documentos');
  return [h('h2', {}, 'Pedidos de documentos'),
    tabela(['Processo', 'Documento', 'Fonte', 'Status', 'Ações'], l.map((d) => h('tr', {},
      h('td', {}, d.numero || ''), h('td', {}, d.documento), h('td', {}, d.fonte_registro), h('td', {}, chip(d.status)),
      h('td', {}, acao('Recebido e conferido', () => api('POST', `/api/documentos/${d.id}/status`, { status: 'recebido' })),
        acao('Dispensar', () => api('POST', `/api/documentos/${d.id}/status`, { status: 'dispensado' }))))))];
};

TELAS.clientes = async () => {
  const busca = h('input', { placeholder: 'buscar por nome' });
  const area = h('div');
  const carregar = async () => {
    const l = await api('GET', '/api/clientes?q=' + encodeURIComponent(busca.value));
    area.replaceChildren(tabela(['Nome', 'CPF', 'Contatos verificados', 'Vínculo local revisado', 'Bloqueio'], l.map((c) => {
      const tel = h('input', { placeholder: '+55…', size: 14 });
      const cpf = h('input', { placeholder: 'CPF', size: 14 });
      return h('tr', {},
        h('td', {}, c.nome, h('div', {}, chip(c.origem)), c.identidade_confirmada_em ? chip('identidade já confirmada', 'ok') : null),
        h('td', {}, c.cpf || '—'),
        h('td', {}, (c.contatos || []).map((t) => h('div', {}, t.tel, ' ', chip(t.verificado ? 'verificado' : 'não verificado', t.verificado ? 'ok' : 'pend'),
          acao('remover', () => api('POST', `/api/clientes/${c.id}/contato/remover`, { contato_id: t.id }))))),
        h('td', {}, h('div', { class: 'linha' }, tel, acao('Vincular telefone', () => api('POST', `/api/clientes/${c.id}/contato`, { telefone: tel.value }))),
          EU.papel === 'admin' ? h('div', { class: 'linha' }, cpf, acao('Gravar CPF (só hash)', () => api('POST', `/api/clientes/${c.id}/cpf`, { cpf: cpf.value }))) : null),
        h('td', {}, acao(c.bloqueado ? 'Desbloquear' : 'Bloquear', () => api('POST', `/api/clientes/${c.id}/bloqueio`, { bloqueado: !c.bloqueado }))));
    })));
  };
  busca.addEventListener('keydown', (e) => { if (e.key === 'Enter') carregar(); });
  await carregar();
  return [h('h2', {}, 'Clientes'), h('p', {}, 'A API do Astrea não expõe CPF nem telefone: eles entram aqui por vínculo local revisado, com auditoria. O CPF é guardado só como hash.'),
    h('div', { class: 'linha' }, busca, h('button', { onclick: carregar }, 'Buscar')), area];
};

TELAS.processos = async () => {
  const l = await api('GET', '/api/processos');
  const { setores } = await api('GET', '/api/setores');
  return [h('h2', {}, 'Processos'),
    tabela(['Número', 'Clientes', 'Tipo / classe / etiquetas', 'Setor', 'Situação', 'Ações'], l.map((p) => {
      const sel = h('select', {}, h('option', { value: '' }, '— sem setor —'), setores.filter((s) => !s.e_clarinha).map((s) => h('option', { value: s.id, selected: s.id === p.setor_id }, s.nome)));
      return h('tr', { class: p.setor_conflito ? 'alta' : '' },
        h('td', {}, p.numero || '(sem número)', h('div', {}, p.assunto)), h('td', {}, p.clientes || ''),
        h('td', {}, p.tipo, h('div', {}, p.classe), (p.etiquetas || []).map((e) => chip(e))),
        h('td', {}, p.setor_id || chip('sem setor', 'pend'), p.setor_conflito ? chip('conflito de área', 'ruim') : null, p.setor_origem === 'local_aprovado' ? chip('aprovado localmente', 'ok') : null),
        h('td', {}, chip(p.status), p.automacao_suspensa ? chip('automação suspensa', 'ruim') : null, h('div', {}, 'fonte ' + dt(p.atualizado_fonte))),
        h('td', {}, h('div', { class: 'linha' }, sel, acao('Aprovar setor', () => api('POST', `/api/processos/${p.id}/setor`, { setor_id: sel.value || null }))),
          acao(p.automacao_suspensa ? 'Retomar automação' : 'Suspender automação', () => api('POST', `/api/processos/${p.id}/automacao`, { suspensa: !p.automacao_suspensa }))));
    }))];
};

TELAS.conversas = async () => {
  const l = await api('GET', '/api/conversas');
  return [h('h2', {}, 'Conversas'), h('p', {}, 'Pausar uma conversa faz a Clarinha parar de responder nela; as mensagens continuam registradas no protocolo.'),
    tabela(['Telefone', 'Cliente', 'Estado', 'Última atividade', ''], l.map((c) => h('tr', {},
      h('td', {}, c.telefone_e164), h('td', {}, c.nome || '—', c.confirmada ? chip('confirmada', 'ok') : null), h('td', {}, c.estado), h('td', {}, dt(c.ultima_atividade)),
      h('td', {}, acao(c.pausada ? 'Retomar' : 'Pausar', () => api('POST', `/api/conversas/${c.id}/pausa`, { pausada: !c.pausada }), c.pausada ? '' : 'secundario')))))];
};

TELAS.setores = async () => {
  const { setores, rotas } = await api('GET', '/api/setores');
  const admin = EU.papel === 'admin';
  const novo = { id: h('input', { placeholder: 'id (ex.: familia)' }), nome: h('input', { placeholder: 'nome' }), tel: h('input', { placeholder: '+55…' }) };
  return [h('h2', {}, 'Setores (WhatsApp de cada equipe)'),
    h('p', {}, 'Apenas a Clarinha responde no número dela. Cada equipe atende no WhatsApp do próprio setor. Alterações exigem administrador e ficam na auditoria. Número alterado volta a "não validado".'),
    tabela(['Setor', 'WhatsApp', 'Situação', admin ? 'Ações' : ''], setores.map((s) => {
      const tel = h('input', { value: s.whatsapp_e164 || '', size: 16 });
      return h('tr', {}, h('td', {}, s.nome, h('div', {}, s.id)), h('td', {}, s.e_clarinha ? s.whatsapp_e164 + ' (número da Clarinha, nunca destino)' : admin ? tel : s.whatsapp_e164 || '—'),
        h('td', {}, s.e_clarinha ? chip('Clarinha') : s.validado ? chip('validado', 'ok') : chip('não validado', 'pend'), s.ativo ? null : chip('inativo', 'ruim')),
        h('td', {}, admin && !s.e_clarinha ? [acao('Salvar', () => api('POST', '/api/setores', { id: s.id, nome: s.nome, descricao: s.descricao, whatsapp: tel.value, ativo: s.ativo })),
          !s.validado && s.whatsapp_e164 ? acao('Marcar validado', () => api('POST', `/api/setores/${s.id}/validar`)) : null] : null));
    })),
    admin ? h('div', { class: 'linha' }, 'Novo setor:', novo.id, novo.nome, novo.tel, acao('Cadastrar', () => api('POST', '/api/setores', { id: novo.id.value, nome: novo.nome.value, whatsapp: novo.tel.value }))) : null,
    h('h2', {}, 'Rotas'),
    h('p', {}, 'Rota sem setor gera pendência interna prioritária, sem encaminhamento aleatório.'),
    tabela(['Rota', 'Quando usar', 'Setor de destino'], rotas.map((r) => {
      const sel = h('select', { disabled: !admin }, h('option', { value: '' }, '— destino pendente —'), setores.filter((s) => !s.e_clarinha).map((s) => h('option', { value: s.id, selected: s.id === r.setor_id }, s.nome)));
      return h('tr', {}, h('td', {}, r.chave), h('td', {}, r.descricao), h('td', {}, h('div', { class: 'linha' }, sel, admin ? acao('Salvar', () => api('POST', '/api/rotas', { chave: r.chave, setor_id: sel.value || null })) : null)));
    }))];
};

TELAS.conexoes = async (v) => {
  const s = await api('GET', '/api/sincronizacoes');
  const c = v.conexoes;
  const res = h('div');
  return [h('h2', {}, 'Conexões'),
    h('div', { class: 'cartao' },
      h('div', {}, 'WhatsApp: transporte ', chip(c.transporte), ' · envio real no .env: ', chip(c.envio_real_permitido_env ? 'permitido' : 'não permitido', c.envio_real_permitido_env ? 'pend' : 'ok'),
        ' · CRM Perin: ', chip(c.crm_configurado ? 'token no .env' : 'não configurado'),
        ' · recebimento: ', chip(c.crm_recebendo ? 'ligado' : 'desligado', c.crm_recebendo ? 'ok' : 'pend')),
      c.piloto && c.piloto.length ? h('div', { class: 'aviso' }, 'Piloto: respostas REAIS só para ' + c.piloto.join(', ') + '. Todos os outros destinos, inclusive setores, continuam em prévia enquanto o Dry Run estiver ligado.') : null,
      h('div', {}, 'Número exclusivo da Clarinha: ' + c.numero_clarinha + ' (setor da Clarinha no CRM)'),
      h('div', { class: 'aviso' }, 'Em Dry Run, as mensagens recebidas pelo CRM geram só prévias: nada é enviado.'),
      c.crm_recebendo && EU.papel === 'admin' ? h('div', { class: 'linha' },
        acao('Buscar mensagens agora', async () => { const r = await api('POST', '/api/crm/receber'); return `CRM: ${r.conversas} conversa(s) consultada(s), ${r.mensagens} mensagem(ns) nova(s).`; })) : null,
      h('div', {}, 'Astrea: ', chip(c.astrea_configurado ? 'credenciais no .env' : 'não configurado')),
      c.astrea_configurado && EU.papel === 'admin' ? h('div', { class: 'linha' },
        acao('Autorizar no navegador (Device Code)', async () => { const r = await api('POST', '/api/astrea/autorizar'); return h('span', {}, 'Abra ', h('a', { href: r.verification_uri_complete, target: '_blank', rel: 'noopener noreferrer' }, r.verification_uri_complete), ` e confirme o código ${r.user_code}. Depois clique em Importação inicial.`); }),
        acao('Importação inicial', () => api('POST', '/api/astrea/sincronizar', { tipo: 'inicial' })),
        acao('Sincronizar novidades', () => api('POST', '/api/astrea/sincronizar', { tipo: 'incremental' }))) : null, res),
    h('h2', {}, 'Sincronizações'),
    tabela(['Início', 'Tipo', 'Etapa', 'Status', 'Páginas', 'Por área', 'Erro'], s.map((x) => h('tr', { class: x.status === 'falha' ? 'alta' : '' },
      h('td', {}, dt(x.iniciado)), h('td', {}, x.tipo), h('td', {}, x.etapa, h('div', {}, 'última atividade ' + dt(x.ultima_atividade))), h('td', {}, chip(x.status, x.status === 'concluida' ? 'ok' : x.status === 'falha' ? 'ruim' : 'pend')),
      h('td', {}, String(x.paginas)), h('td', {}, Object.entries(x.contagens || {}).map(([a, n]) => chip(`${a}: ${n}`))), h('td', {}, x.erro_sanitizado || ''))))];
};

TELAS.auditoria = async () => {
  if (EU.papel === 'atendente') return h('div', { class: 'aviso' }, 'Auditoria disponível para supervisão e administração.');
  const l = await api('GET', '/api/auditoria');
  return [h('h2', {}, 'Auditoria'), tabela(['Quando', 'Quem', 'Ação', 'Entidade', 'Detalhes'], l.map((a) => h('tr', {},
    h('td', {}, dt(a.ts)), h('td', {}, a.ator), h('td', {}, a.acao), h('td', {}, `${a.entidade || ''} ${a.entidade_id || ''}`), h('td', {}, h('pre', { class: 'pre' }, JSON.stringify(a.detalhes))))))];
};

(async () => {
  try {
    EU = await api('GET', '/api/eu');
    document.getElementById('quem').textContent = `${EU.email} (${EU.papel})`;
    document.getElementById('sair').addEventListener('click', async () => { await api('POST', '/api/sair'); EU = null; mostrarSemSessao('Você saiu.'); });
    await render();
    setInterval(() => { if (['visao', 'protocolos', 'falhas', 'conexoes'].includes(aba)) render(); }, 30000);
  } catch { /* sem sessão: mensagem já exibida */ }
})();
