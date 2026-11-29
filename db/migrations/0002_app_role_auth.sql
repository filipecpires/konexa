-- Konexa - 0002: role da aplicação, login por api key e endurecimento.
--
-- Roles:
--   konexa_app  -> role com LOGIN usada pela API. NÃO é superuser, NÃO tem BYPASSRLS e NÃO é
--                  dona de nenhuma tabela: o RLS (habilitado e FORÇADO em 0001) vale sempre.
--                  A senha NÃO fica na migration: defina fora dela
--                  (ex.: `alter role konexa_app password '...'` via secret manager/Coolify).
--   konexa_auth -> role NOLOGIN, dona apenas da função de login. Enxerga somente as colunas
--                  (id, api_key_hash) de tenants, por uma policy exclusiva dela. Ninguém
--                  consegue "virar" konexa_auth; ela só é exercida via SECURITY DEFINER.
--
-- Roles são globais no cluster, por isso a criação é idempotente.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'konexa_app') then
    create role konexa_app login nosuperuser nocreatedb nocreaterole noinherit nobypassrls;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'konexa_auth') then
    create role konexa_auth nologin nosuperuser nocreatedb nocreaterole noinherit nobypassrls;
  end if;
end $$;

-- Garante os atributos mesmo se as roles já existiam com outra configuração.
alter role konexa_app nosuperuser nobypassrls;
alter role konexa_auth nologin nosuperuser nobypassrls;

-- Só hash sha256 (hex) da api key é aceito: impede gravar a chave crua por engano.
alter table tenants
  add constraint tenants_api_key_hash_sha256 check (api_key_hash ~ '^[0-9a-f]{64}$');

-- Privilégios da aplicação (concedidos tabela a tabela: tabelas novas NÃO herdam acesso
-- automaticamente; cada migration deve conceder e habilitar/forçar RLS explicitamente).
grant usage on schema public to konexa_app;
grant select, insert, update, delete
  on tenants, agents, provider_keys, tasks, cost_records, memory_items
  to konexa_app;

-- Login por api key -------------------------------------------------------------
grant usage on schema public to konexa_auth;
grant select (id, api_key_hash) on tenants to konexa_auth;

create policy auth_lookup on tenants
  for select
  to konexa_auth
  using (true);

create function public.auth_tenant_by_api_key(key_hash text)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select t.id from public.tenants t where t.api_key_hash = key_hash limit 1;
$$;

alter function public.auth_tenant_by_api_key(text) owner to konexa_auth;
revoke all on function public.auth_tenant_by_api_key(text) from public;
grant execute on function public.auth_tenant_by_api_key(text) to konexa_app;
