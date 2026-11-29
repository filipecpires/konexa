-- Konexa - 0003: provedor Gemini e custo desconhecido.
--
-- * `provider` passa a aceitar 'gemini' (adaptador novo em packages/providers).
-- * `cost_records.cost_usd` passa a aceitar NULL = custo desconhecido (modelo sem preço
--   configurado). NULL NÃO deve ser convertido para 0: somatórios devem tratá-lo à parte.

alter table agents drop constraint agents_provider_check;
alter table agents add constraint agents_provider_check
  check (provider in ('anthropic', 'openai', 'gemini'));

alter table provider_keys drop constraint provider_keys_provider_check;
alter table provider_keys add constraint provider_keys_provider_check
  check (provider in ('anthropic', 'openai', 'gemini'));

alter table cost_records alter column cost_usd drop not null;
alter table cost_records add constraint cost_records_provider_check
  check (provider in ('anthropic', 'openai', 'gemini'));
