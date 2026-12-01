-- =====================================================================
-- J.A.R.V.I.S. 3.0 — Personal Life Operating System (fase 1)
-- Somente ADIÇÕES: nenhuma tabela, coluna ou linha existente é removida.
-- Reversão em supabase/rollback/20261201000005_down.sql.
--
-- Novidades:
--   companies          Cérebro empresarial (uma base por empresa)
--   decisions          Diário de decisões
--   knowledge_links    Conexões do Mapa Neural (confirmadas x sugeridas)
--   life_areas         Roda da vida (autoavaliação voluntária)
--   budget_lines       Orçamento mensal (receitas, despesas, investimentos)
--   vault_keys/items   Cofre digital cifrado NO APARELHO (o servidor só vê texto cifrado)
--   vault_access_log   Histórico de acesso ao cofre (somente inclusão)
--   + colunas novas em notes, projects, user_memories e goals
-- =====================================================================

-- ------------------------------------------------------------- Empresas
create table public.companies (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  name text not null check (char_length(btrim(name)) between 1 and 120),
  segment text check (char_length(segment) <= 120),
  description text check (char_length(description) <= 4000),
  business_model text check (char_length(business_model) <= 4000),
  objectives text check (char_length(objectives) <= 4000),
  products text check (char_length(products) <= 4000),
  customers text check (char_length(customers) <= 4000),
  systems text check (char_length(systems) <= 2000),
  status text not null default 'active' check (status in ('idea', 'active', 'paused', 'closed')),
  color text check (color ~ '^#[0-9a-fA-F]{6}$'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id)
);
create unique index companies_user_name_uq on public.companies (user_id, lower(btrim(name)));

-- ------------------------------------------- Vínculos com empresas existentes
alter table public.projects add column company_id uuid;
alter table public.projects
  add constraint projects_company_fk foreign key (company_id, user_id) references public.companies (id, user_id) on delete set null (company_id);
create index projects_company_idx on public.projects (company_id) where company_id is not null;

-- Notas viram itens do "Meu Cérebro": tipo, empresa, resumo, link e alerta de credencial.
alter table public.notes
  add column kind text not null default 'note'
    check (kind in ('note', 'idea', 'decision', 'study', 'strategy', 'link', 'meeting', 'document', 'conversation', 'capture', 'finance', 'contact')),
  add column company_id uuid,
  add column summary text check (char_length(summary) <= 2000),
  add column url text check (url is null or url ~* '^https?://'),
  add column has_secret boolean not null default false;
alter table public.notes
  add constraint notes_company_fk foreign key (company_id, user_id) references public.companies (id, user_id) on delete set null (company_id);
create index notes_user_kind_idx on public.notes (user_id, kind) where deleted_at is null;
create index notes_company_idx on public.notes (company_id) where company_id is not null;

-- Memórias com empresa, contexto e marca de "substituída" (sem apagar o histórico).
alter table public.user_memories
  add column company_id uuid,
  add column context text check (char_length(context) <= 500),
  add column superseded_at timestamptz;
alter table public.user_memories
  add constraint user_memories_company_fk foreign key (company_id, user_id) references public.companies (id, user_id) on delete set null (company_id);
create index user_memories_company_idx on public.user_memories (company_id) where company_id is not null;

-- Metas ligadas às áreas da vida, com ponto de partida e hierarquia (meta → marcos → semana → dia).
alter table public.goals
  add column area_key text check (char_length(area_key) <= 40),
  add column baseline numeric,
  add column company_id uuid,
  add column parent_id uuid,
  add column horizon text not null default 'main' check (horizon in ('main', 'milestone', 'month', 'week', 'day'));
alter table public.goals add constraint goals_id_user_uq unique (id, user_id);
alter table public.goals
  add constraint goals_company_fk foreign key (company_id, user_id) references public.companies (id, user_id) on delete set null (company_id),
  add constraint goals_parent_fk foreign key (parent_id, user_id) references public.goals (id, user_id) on delete cascade,
  add constraint goals_not_own_parent check (parent_id is null or parent_id <> id);
create index goals_company_idx on public.goals (company_id) where company_id is not null;
create index goals_parent_idx on public.goals (parent_id) where parent_id is not null;

-- ------------------------------------------------------ Diário de decisões
create table public.decisions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  title text not null check (char_length(btrim(title)) between 1 and 200),
  context text check (char_length(context) <= 4000),
  choice text check (char_length(choice) <= 2000),
  alternatives text check (char_length(alternatives) <= 4000),
  rationale text check (char_length(rationale) <= 4000),
  expected_outcome text check (char_length(expected_outcome) <= 2000),
  company_id uuid,
  project_id uuid,
  decided_on date not null default current_date,
  review_on date,
  outcome text check (char_length(outcome) <= 4000),
  outcome_rating smallint check (outcome_rating between 1 and 5),
  status text not null default 'decided' check (status in ('open', 'decided', 'reviewed', 'reverted')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id),
  foreign key (company_id, user_id) references public.companies (id, user_id) on delete set null (company_id),
  foreign key (project_id, user_id) references public.projects (id, user_id) on delete set null (project_id)
);
create index decisions_user_idx on public.decisions (user_id, decided_on desc);
create index decisions_company_idx on public.decisions (company_id) where company_id is not null;
create index decisions_project_idx on public.decisions (project_id) where project_id is not null;
create index decisions_review_idx on public.decisions (user_id, review_on) where review_on is not null and status <> 'reviewed';

-- -------------------------------------------------- Conexões do Mapa Neural
create table public.knowledge_links (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  source_type text not null check (source_type in ('company', 'project', 'note', 'task', 'event', 'decision', 'memory', 'goal')),
  source_id uuid not null,
  target_type text not null check (target_type in ('company', 'project', 'note', 'task', 'event', 'decision', 'memory', 'goal')),
  target_id uuid not null,
  relation text not null default 'relacionado' check (char_length(relation) between 1 and 60),
  status text not null default 'confirmed' check (status in ('confirmed', 'suggested', 'rejected')),
  origin text not null default 'manual' check (origin in ('manual', 'ai', 'rule')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (not (source_type = target_type and source_id = target_id))
);
create unique index knowledge_links_uq on public.knowledge_links (user_id, source_type, source_id, target_type, target_id, relation);
create index knowledge_links_target_idx on public.knowledge_links (user_id, target_type, target_id);

-- ------------------------------------------------------------ Roda da vida
create table public.life_areas (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  key text not null check (key ~ '^[a-z0-9_]{2,40}$'),
  name text not null check (char_length(btrim(name)) between 1 and 60),
  current_score smallint check (current_score between 0 and 10),
  desired_score smallint check (desired_score between 0 and 10),
  weight smallint not null default 1 check (weight between 0 and 10),
  visible boolean not null default true,
  position smallint not null default 0,
  note text check (char_length(note) <= 1000),
  assessed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, key)
);

-- ------------------------------------------------------- Orçamento mensal
create table public.budget_lines (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  kind text not null check (kind in ('income', 'expense', 'investment', 'debt', 'transfer')),
  name text not null check (char_length(btrim(name)) between 1 and 120),
  amount numeric(12, 2) not null check (amount >= 0),
  frequency text not null default 'monthly' check (frequency in ('weekly', 'monthly', 'yearly')),
  category text check (char_length(category) <= 60),
  essential boolean not null default false,
  due_day smallint check (due_day between 1 and 31),
  company_id uuid,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (company_id, user_id) references public.companies (id, user_id) on delete set null (company_id)
);
create index budget_lines_user_idx on public.budget_lines (user_id) where active;
create index budget_lines_company_idx on public.budget_lines (company_id) where company_id is not null;

-- ------------------------------------------------------------- Cofre digital
-- A chave nasce de uma senha mestra digitada no aparelho (PBKDF2 + AES-GCM).
-- O banco guarda apenas: sal, número de iterações e um "verificador" cifrado.
create table public.vault_keys (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  salt text not null check (char_length(salt) between 16 and 200),
  kdf_iterations int not null check (kdf_iterations >= 100000),
  verifier_iv text not null check (char_length(verifier_iv) between 8 and 100),
  verifier_ct text not null check (char_length(verifier_ct) between 8 and 1000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id)
);

create table public.vault_items (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  label text not null check (char_length(btrim(label)) between 1 and 120),
  kind text not null default 'other' check (kind in ('api_token', 'password', 'recovery_code', 'document', 'confidential', 'other')),
  service text check (char_length(service) <= 120),
  iv text not null check (char_length(iv) between 8 and 100),
  ciphertext text not null check (char_length(ciphertext) between 8 and 200000),
  company_id uuid,
  rotate_recommended boolean not null default false,
  last_accessed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id),
  foreign key (company_id, user_id) references public.companies (id, user_id) on delete set null (company_id)
);
create index vault_items_user_idx on public.vault_items (user_id, label);
create index vault_items_company_idx on public.vault_items (company_id) where company_id is not null;

create table public.vault_access_log (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  item_id uuid,
  action text not null check (action in ('setup', 'unlock', 'unlock_failed', 'lock', 'view', 'copy', 'create', 'update', 'delete', 'migrate_from_note')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index vault_access_log_user_idx on public.vault_access_log (user_id, created_at desc);

-- ------------------------------------------------------------- Gatilhos
do $$
declare t text;
begin
  foreach t in array array['companies','decisions','knowledge_links','life_areas','budget_lines','vault_keys','vault_items'] loop
    execute format('create trigger %I before update on public.%I for each row execute function public.set_updated_at()', t || '_updated_at', t);
  end loop;
end $$;

-- ----------------------------------------------------------- RLS e GRANTs
do $$
declare t text;
begin
  foreach t in array array['companies','decisions','knowledge_links','life_areas','budget_lines','vault_keys','vault_items'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from anon, authenticated', t);
    execute format('grant select, insert, update, delete on table public.%I to authenticated', t);
    execute format('grant all on table public.%I to service_role', t);
    execute format('create policy %I on public.%I for select to authenticated using ((select auth.uid()) = user_id)', t || '_select_own', t);
    execute format('create policy %I on public.%I for insert to authenticated with check ((select auth.uid()) = user_id)', t || '_insert_own', t);
    execute format('create policy %I on public.%I for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id)', t || '_update_own', t);
    execute format('create policy %I on public.%I for delete to authenticated using ((select auth.uid()) = user_id)', t || '_delete_own', t);
  end loop;
end $$;

-- Histórico do cofre: o dono lê e acrescenta; ninguém (nem o dono) altera ou apaga pelo app.
alter table public.vault_access_log enable row level security;
revoke all on table public.vault_access_log from anon, authenticated;
grant select, insert on table public.vault_access_log to authenticated;
grant all on table public.vault_access_log to service_role;
create policy vault_access_log_select_own on public.vault_access_log for select to authenticated using ((select auth.uid()) = user_id);
create policy vault_access_log_insert_own on public.vault_access_log for insert to authenticated with check ((select auth.uid()) = user_id);
