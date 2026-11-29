-- Konexa - migration inicial (Fase 0)
-- Isolamento por RLS: a aplicação executa `SET LOCAL app.tenant_id = '<uuid>'` em cada transação.
-- A role da aplicação NÃO pode ser superuser nem ter BYPASSRLS.

create extension if not exists vector;
create extension if not exists pgcrypto;

create table tenants (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  api_key_hash text not null unique,
  wrapped_dek text not null, -- DEK do tenant cifrada pela KEK (KEK fica fora do banco)
  created_at timestamptz not null default now()
);

create table agents (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  name text not null,
  description text not null default '',
  provider text not null check (provider in ('anthropic', 'openai')),
  model text not null,
  system_prompt text not null default '',
  created_at timestamptz not null default now()
);

create table provider_keys (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  provider text not null check (provider in ('anthropic', 'openai')),
  encrypted_key text not null, -- envelope AES-256-GCM (v1.iv.tag.ct)
  last4 text not null,
  created_at timestamptz not null default now(),
  unique (tenant_id, provider)
);

create table tasks (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  agent_id uuid not null references agents(id) on delete cascade,
  state text not null check (state in ('submitted','working','input-required','completed','failed','canceled')),
  input text not null,
  output text,
  depth int not null default 0 check (depth between 0 and 3),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table cost_records (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  task_id uuid not null references tasks(id) on delete cascade,
  agent_id uuid not null references agents(id) on delete cascade,
  provider text not null,
  model text not null,
  input_tokens int not null check (input_tokens >= 0),
  output_tokens int not null check (output_tokens >= 0),
  cost_usd numeric(14, 8) not null check (cost_usd >= 0),
  created_at timestamptz not null default now()
);

create table memory_items (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references tenants(id) on delete cascade,
  agent_id uuid references agents(id) on delete set null,
  content text not null,
  embedding vector(1536),
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index on agents (tenant_id);
create index on tasks (tenant_id, agent_id);
create index on cost_records (tenant_id, created_at);
create index on memory_items (tenant_id);
create index on memory_items using hnsw (embedding vector_cosine_ops);

-- RLS --------------------------------------------------------------
alter table tenants enable row level security;
alter table tenants force row level security;
create policy tenant_isolation on tenants
  using (id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  with check (id = nullif(current_setting('app.tenant_id', true), '')::uuid);

do $$
declare t text;
begin
  foreach t in array array['agents','provider_keys','tasks','cost_records','memory_items'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format(
      'create policy tenant_isolation on %I
         using (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)
         with check (tenant_id = nullif(current_setting(''app.tenant_id'', true), '''')::uuid)', t);
  end loop;
end $$;
-- Nota: o login por api key (busca de tenants por api_key_hash) precisa de uma função
-- SECURITY DEFINER dedicada, pois ocorre antes de app.tenant_id ser conhecido.
