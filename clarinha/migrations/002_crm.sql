-- Recebimento pelo CRM Perin por consulta (o CRM não envia webhooks a integrações).
-- Até onde cada conversa do setor da Clarinha já foi lida.
CREATE TABLE crm_conversas (
  conversa_id  text PRIMARY KEY,
  ultima_vista timestamptz NOT NULL,
  atualizado   timestamptz NOT NULL DEFAULT now()
);
