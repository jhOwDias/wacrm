-- Celular confirmado pela Clarinha com nome (Astrea) + CPF (contato do CRM deste celular).
ALTER TABLE contatos DROP CONSTRAINT contatos_origem_check;
ALTER TABLE contatos ADD CONSTRAINT contatos_origem_check CHECK (origem IN ('astrea','vinculo_local_revisado','crm_conferido'));
