-- Clarinha: esquema inicial. Banco novo e independente da instalação anterior.

CREATE TABLE config (
  chave       text PRIMARY KEY,
  valor       jsonb NOT NULL,
  atualizado  timestamptz NOT NULL DEFAULT now()
);

-- Equipes / setores com WhatsApp próprio. A Clarinha também é cadastrada,
-- marcada como e_clarinha, para que nunca seja usada como destino.
CREATE TABLE setores (
  id             text PRIMARY KEY,
  nome           text NOT NULL,
  descricao      text NOT NULL DEFAULT '',
  whatsapp_e164  text,
  e_clarinha     boolean NOT NULL DEFAULT false,
  ativo          boolean NOT NULL DEFAULT true,
  validado       boolean NOT NULL DEFAULT false,  -- número testado e confirmado com o escritório
  atualizado     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT whatsapp_formato CHECK (whatsapp_e164 IS NULL OR whatsapp_e164 ~ '^\+[1-9][0-9]{7,14}$')
);
CREATE UNIQUE INDEX setores_whatsapp_unico ON setores (whatsapp_e164) WHERE whatsapp_e164 IS NOT NULL;

-- Rotas: para cada tipo de atendimento, qual setor recebe. setor_id nulo = destino pendente.
CREATE TABLE rotas (
  chave       text PRIMARY KEY,
  descricao   text NOT NULL,
  setor_id    text REFERENCES setores(id),
  atualizado  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE usuarios (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email     text NOT NULL UNIQUE,
  nome      text NOT NULL DEFAULT '',
  papel     text NOT NULL CHECK (papel IN ('admin','supervisor','atendente')),
  setor_id  text REFERENCES setores(id),
  ativo     boolean NOT NULL DEFAULT true,
  criado    timestamptz NOT NULL DEFAULT now()
);

-- Ingresso descartável (uso único, curta duração). Só o hash é guardado.
CREATE TABLE ingressos (
  token_hash  text PRIMARY KEY,
  usuario_id  uuid NOT NULL REFERENCES usuarios(id),
  expira      timestamptz NOT NULL,
  usado_em    timestamptz
);

CREATE TABLE sessoes (
  id_hash     text PRIMARY KEY,
  usuario_id  uuid NOT NULL REFERENCES usuarios(id),
  csrf        text NOT NULL,
  expira      timestamptz NOT NULL,
  criado      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE auditoria (
  id          bigserial PRIMARY KEY,
  ts          timestamptz NOT NULL DEFAULT now(),
  ator        text NOT NULL,             -- email do usuário ou 'sistema'
  acao        text NOT NULL,
  entidade    text,
  entidade_id text,
  detalhes    jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX auditoria_ts ON auditoria (ts DESC);

-- Clientes. CPF não é guardado em claro: apenas HMAC (com pimenta local) e os 2 últimos dígitos.
CREATE TABLE clientes (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  origem                   text NOT NULL DEFAULT 'astrea',
  origem_id                text,
  nome                     text NOT NULL,
  nome_normalizado         text NOT NULL,
  cpf_hash                 text,
  cpf_final                text,
  setor_confirmado_id      text REFERENCES setores(id),
  identidade_confirmada_em timestamptz,
  bloqueado                boolean NOT NULL DEFAULT false,   -- bloqueio local, preservado na sincronização
  atualizado               timestamptz NOT NULL DEFAULT now(),
  UNIQUE (origem, origem_id)
);
CREATE INDEX clientes_nome ON clientes (nome_normalizado);
CREATE INDEX clientes_cpf ON clientes (cpf_hash);

CREATE TABLE contatos (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  cliente_id    uuid NOT NULL REFERENCES clientes(id) ON DELETE CASCADE,
  telefone_e164 text NOT NULL,
  origem        text NOT NULL CHECK (origem IN ('astrea','vinculo_local_revisado')),
  verificado    boolean NOT NULL DEFAULT false,
  revisado_por  text,
  ativo         boolean NOT NULL DEFAULT true,
  criado        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (cliente_id, telefone_e164)
);
CREATE INDEX contatos_tel ON contatos (telefone_e164);

CREATE TABLE processos (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  origem              text NOT NULL DEFAULT 'astrea',
  origem_id           text,
  numero              text,                 -- apenas dígitos, zeros preservados
  tipo                text NOT NULL DEFAULT 'judicial' CHECK (tipo IN ('judicial','administrativo')),
  classe              text NOT NULL DEFAULT '',
  assunto             text NOT NULL DEFAULT '',
  etiquetas           text[] NOT NULL DEFAULT '{}',
  area_fonte          text NOT NULL DEFAULT '',   -- texto livre da origem; nunca dividido por vírgulas
  setor_id            text REFERENCES setores(id),
  setor_origem        text NOT NULL DEFAULT 'sincronizacao' CHECK (setor_origem IN ('sincronizacao','local_aprovado')),
  setor_conflito      boolean NOT NULL DEFAULT false,
  referencias_admin   text[] NOT NULL DEFAULT '{}',
  status              text NOT NULL DEFAULT 'ativo' CHECK (status IN ('ativo','arquivado','extinto','desistencia','encerrado','fora_da_lista_ativa')),
  automacao_suspensa  boolean NOT NULL DEFAULT false,
  atualizado_fonte    timestamptz,
  ultima_movimentacao timestamptz,
  andamentos_lidos_ate timestamptz,
  atualizado          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (origem, origem_id)
);
CREATE INDEX processos_numero ON processos (numero);

CREATE TABLE processo_clientes (
  processo_id  uuid NOT NULL REFERENCES processos(id) ON DELETE CASCADE,
  cliente_id   uuid NOT NULL REFERENCES clientes(id) ON DELETE CASCADE,
  papel        text NOT NULL DEFAULT 'cliente',
  origem       text NOT NULL DEFAULT 'astrea',   -- 'astrea' ou 'vinculo_local_aprovado'
  aprovado_por text,
  PRIMARY KEY (processo_id, cliente_id)
);

-- Andamentos / publicações. Datas guardadas separadamente.
CREATE TABLE andamentos (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  processo_id             uuid NOT NULL REFERENCES processos(id) ON DELETE CASCADE,
  origem_id               text NOT NULL UNIQUE,
  fonte_registro          text NOT NULL,           -- identificador da publicação/registro de origem
  tipo_fonte              text NOT NULL DEFAULT 'historico' CHECK (tipo_fonte IN ('historico','publicacao','agenda')),
  texto                   text NOT NULL,           -- texto da origem: uso interno, nunca repassado na íntegra
  categorias              text[] NOT NULL DEFAULT '{}',
  data_publicacao         date,
  primeira_disponibilidade timestamptz,            -- nulo quando a origem não informa
  detectado_em            timestamptz NOT NULL DEFAULT now(),
  importacao_inicial      boolean NOT NULL DEFAULT false,
  processado_em           timestamptz
);
CREATE INDEX andamentos_proc ON andamentos (processo_id, detectado_em DESC);

-- Compromissos (audiências e perícias) com versões.
CREATE TABLE eventos (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  processo_id             uuid NOT NULL REFERENCES processos(id) ON DELETE CASCADE,
  origem_id               text NOT NULL UNIQUE,
  tipo                    text NOT NULL CHECK (tipo IN ('audiencia','pericia')),
  versao                  int NOT NULL DEFAULT 1,
  status                  text NOT NULL DEFAULT 'agendado' CHECK (status IN ('agendado','cancelado','reagendado_substituido','realizado')),
  data_hora               timestamptz,
  fuso                    text NOT NULL DEFAULT 'America/Campo_Grande',
  modalidade              text,
  local                   text,
  acesso                  text,
  orientacoes             text,
  fonte_registro          text NOT NULL,
  data_publicacao         date,
  primeira_disponibilidade timestamptz,
  detectado_em            timestamptz NOT NULL DEFAULT now(),
  aviso_enviado_em        timestamptz,
  importacao_inicial      boolean NOT NULL DEFAULT false,
  revisao_pendente        boolean NOT NULL DEFAULT false,
  duplicado_de            uuid REFERENCES eventos(id),
  cliente_situacao        text NOT NULL DEFAULT 'pendente' CHECK (cliente_situacao IN
                            ('pendente','avisado','aguardando_confirmacao','confirmado','confirmacao_identidade_pendente','nao_localizado','nao_enviado')),
  confirmado_em           timestamptz,
  atualizado              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX eventos_proc ON eventos (processo_id, data_hora);

CREATE TABLE eventos_versoes (
  evento_id  uuid NOT NULL REFERENCES eventos(id) ON DELETE CASCADE,
  versao     int NOT NULL,
  dados      jsonb NOT NULL,
  criado     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (evento_id, versao)
);

CREATE TABLE pedidos_documentos (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  processo_id   uuid NOT NULL REFERENCES processos(id) ON DELETE CASCADE,
  andamento_id  uuid REFERENCES andamentos(id),
  documento     text NOT NULL,
  pessoa        text NOT NULL DEFAULT 'cliente',
  acao          text NOT NULL DEFAULT 'apresentar',
  fonte_registro text NOT NULL,
  status        text NOT NULL CHECK (status IN ('pendente','solicitado','recebido','em_analise','dispensado','revisao')),
  criado        timestamptz NOT NULL DEFAULT now(),
  atualizado    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE conversas (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  telefone_e164          text NOT NULL UNIQUE,
  estado                 text NOT NULL DEFAULT 'inicio',
  dados                  jsonb NOT NULL DEFAULT '{}',
  cliente_id             uuid REFERENCES clientes(id),
  processo_id            uuid REFERENCES processos(id),
  confirmado_em          timestamptz,
  tentativas_verificacao int NOT NULL DEFAULT 0,
  pausada                boolean NOT NULL DEFAULT false,
  ultima_atividade       timestamptz NOT NULL DEFAULT now(),
  criado                 timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE mensagens (
  id            bigserial PRIMARY KEY,
  conversa_id   uuid NOT NULL REFERENCES conversas(id) ON DELETE CASCADE,
  direcao       text NOT NULL CHECK (direcao IN ('entrada','saida')),
  provedor_id   text,
  texto         text NOT NULL,
  criado        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX mensagens_provedor ON mensagens (provedor_id) WHERE provedor_id IS NOT NULL;

-- Protocolos de retorno (encaminhamentos entre WhatsApps).
CREATE SEQUENCE protocolo_numero START 1001;
CREATE TABLE protocolos (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  numero         bigint NOT NULL UNIQUE DEFAULT nextval('protocolo_numero'),
  conversa_id    uuid REFERENCES conversas(id),
  telefone_e164  text NOT NULL,
  cliente_id     uuid REFERENCES clientes(id),
  processo_id    uuid REFERENCES processos(id),
  setor_id       text REFERENCES setores(id),
  rota_chave     text,
  motivo         text NOT NULL,
  verificacao    text NOT NULL,
  nome_exibicao  text NOT NULL,
  proximo_passo  text NOT NULL,
  assunto_chave  text NOT NULL,
  estado         text NOT NULL CHECK (estado IN ('aberto','pendente_triagem','assumido','resolvido')),
  prioridade     text NOT NULL DEFAULT 'normal' CHECK (prioridade IN ('normal','alta')),
  acrescimos     jsonb NOT NULL DEFAULT '[]',
  alerta_prazo_em timestamptz,
  assumido_por   text,
  assumido_em    timestamptz,
  resolvido_em   timestamptz,
  criado         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX protocolos_ativos ON protocolos (telefone_e164) WHERE estado IN ('aberto','pendente_triagem','assumido');

-- Fila de saída persistente. Mensagens de Dry Run têm modo 'dry_run' e nunca são transportadas.
CREATE TABLE fila_saida (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  idempotencia       text NOT NULL UNIQUE,
  modo               text NOT NULL CHECK (modo IN ('dry_run','real')),
  finalidade         text NOT NULL,
  destinatario_tipo  text NOT NULL CHECK (destinatario_tipo IN ('cliente','setor')),
  destinatario_e164  text NOT NULL,
  setor_id           text REFERENCES setores(id),
  protocolo_id       uuid REFERENCES protocolos(id),
  evento_id          uuid REFERENCES eventos(id),
  evento_versao      int,
  conversa_id        uuid REFERENCES conversas(id),
  texto              text NOT NULL,
  status             text NOT NULL CHECK (status IN ('previa','pendente','aceito','entregue','falha','esgotada','cancelado','bloqueado')),
  motivo             text NOT NULL,          -- por que foi autorizado/bloqueado/encaminhado
  tentativas         int NOT NULL DEFAULT 0,
  max_tentativas     int NOT NULL DEFAULT 3,
  proxima_tentativa  timestamptz NOT NULL DEFAULT now(),
  provedor_id        text,
  ultimo_erro        text,
  criado             timestamptz NOT NULL DEFAULT now(),
  atualizado         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX fila_pendentes ON fila_saida (status, proxima_tentativa) WHERE modo = 'real';

CREATE TABLE alertas (
  id          bigserial PRIMARY KEY,
  tipo        text NOT NULL,
  severidade  text NOT NULL CHECK (severidade IN ('info','aviso','critico')),
  mensagem    text NOT NULL,
  referencia  text,
  criado      timestamptz NOT NULL DEFAULT now(),
  resolvido_em timestamptz,
  resolvido_por text
);

-- Pendências internas para revisão humana (triagem, rota ausente, publicação ambígua...).
CREATE TABLE pendencias (
  id          bigserial PRIMARY KEY,
  tipo        text NOT NULL,
  prioridade  text NOT NULL DEFAULT 'normal' CHECK (prioridade IN ('normal','alta')),
  descricao   text NOT NULL,
  referencia  text,
  status      text NOT NULL DEFAULT 'aberta' CHECK (status IN ('aberta','resolvida')),
  criado      timestamptz NOT NULL DEFAULT now(),
  resolvido_em timestamptz,
  resolvido_por text
);

CREATE TABLE webhook_recebidos (
  chave      text PRIMARY KEY,
  recebido   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sincronizacoes (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tipo             text NOT NULL CHECK (tipo IN ('inicial','incremental')),
  etapa            text NOT NULL,
  status           text NOT NULL CHECK (status IN ('executando','concluida','falha','interrompida')),
  cursor_atual     text,
  cursores_vistos  text[] NOT NULL DEFAULT '{}',
  paginas          int NOT NULL DEFAULT 0,
  contagens        jsonb NOT NULL DEFAULT '{}',
  filtros          jsonb NOT NULL DEFAULT '{}',
  erro_sanitizado  text,
  ultima_atividade timestamptz NOT NULL DEFAULT now(),
  iniciado         timestamptz NOT NULL DEFAULT now(),
  concluido        timestamptz
);

-- Área de preparação: a base principal só é atualizada quando a importação termina.
CREATE TABLE stg_processos (
  sincronizacao_id uuid NOT NULL REFERENCES sincronizacoes(id) ON DELETE CASCADE,
  origem_id        text NOT NULL,
  dados            jsonb NOT NULL,
  PRIMARY KEY (sincronizacao_id, origem_id)
);

