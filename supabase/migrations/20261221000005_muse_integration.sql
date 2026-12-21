-- =====================================================================
-- J.A.R.V.I.S. FV — Integração com o Muse (assistente pessoal do Franklin).
-- Migration incremental: não apaga nem altera dados existentes.
-- Reversão: supabase/rollback/20261221000005_down.sql
--
-- O que ESTENDE (reaproveitado):
--   • api_tokens          → ganha "kind" (shortcut | muse), escopos e expiração. Só o hash é guardado.
--   • integration_secrets → ganha o tipo de dono "muse_key" (segredo do webhook, cifrado AES-256-GCM).
-- O que é NOVO:
--   muse_settings, muse_rate_limits, muse_idempotency, muse_audit, muse_confirmations, muse_outbox,
--   debts, debt_payments, project_updates, owner_lock, e colunas de consumo de TTS/transcrição.
-- =====================================================================

-- ------------------------------------------------ 1. Chaves do Muse (api_tokens)
alter table public.api_tokens
  add column kind text not null default 'shortcut' check (kind in ('shortcut', 'muse')),
  add column scopes text[] not null default '{}',
  add column expires_at timestamptz;

alter table public.api_tokens
  add constraint api_tokens_muse_rules check (
    kind = 'shortcut'
    or (cardinality(scopes) > 0 and scopes <@ array['jarvis:read', 'jarvis:write']::text[] and expires_at is not null)
  );

-- O app só cria chaves de atalho. Chaves do Muse nascem no servidor (service_role), com escopo e validade.
drop policy api_tokens_insert_own on public.api_tokens;
create policy api_tokens_insert_own on public.api_tokens for insert to authenticated
  with check ((select auth.uid()) = user_id and kind = 'shortcut');

create or replace function public.enforce_api_token_limit()
returns trigger language plpgsql set search_path = '' as $$
declare v_max int := case when new.kind = 'muse' then 5 else 10 end;
begin
  if (select count(*) from public.api_tokens where user_id = new.user_id and kind = new.kind and revoked_at is null) >= v_max then
    raise exception 'limite de % chaves ativas atingido', v_max;
  end if;
  return new;
end $$;

-- Chave de atalho nunca vale para o Muse (nem o contrário).
create or replace function public.use_api_token(p_hash text, p_daily_limit int default 500)
returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid;
  v_count int;
begin
  update public.api_tokens
     set last_used_at = now(),
         uses_count = case when uses_day = current_date then uses_count + 1 else 1 end,
         uses_day = current_date
   where token_hash = p_hash and kind = 'shortcut' and revoked_at is null
     and (expires_at is null or expires_at > now())
  returning user_id, uses_count into v_user, v_count;
  if v_user is null then
    return null;
  end if;
  if v_count > p_daily_limit then
    raise exception 'limite diário de comandos atingido' using errcode = 'P0429';
  end if;
  return v_user;
end $$;
revoke all on function public.use_api_token(text, int) from public, anon, authenticated;
grant execute on function public.use_api_token(text, int) to service_role;

-- Valida a chave do Muse pelo hash, na hora (revogação é imediata) e registra o último uso.
create or replace function public.use_muse_key(p_hash text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.api_tokens;
begin
  select * into r from public.api_tokens where token_hash = p_hash and kind = 'muse';
  if not found then return jsonb_build_object('status', 'invalid'); end if;
  if r.revoked_at is not null then return jsonb_build_object('status', 'revoked'); end if;
  if r.expires_at is not null and r.expires_at <= now() then return jsonb_build_object('status', 'expired'); end if;
  update public.api_tokens
     set last_used_at = now(),
         uses_count = case when uses_day = current_date then uses_count + 1 else 1 end,
         uses_day = current_date
   where id = r.id;
  return jsonb_build_object('status', 'ok', 'user_id', r.user_id, 'key_id', r.id, 'scopes', to_jsonb(r.scopes), 'expires_at', r.expires_at);
end $$;
revoke all on function public.use_muse_key(text) from public, anon, authenticated;
grant execute on function public.use_muse_key(text) to service_role;

-- Segredo do webhook (Jarvis → Muse) guardado cifrado, junto dos demais segredos de integração.
alter table public.integration_secrets drop constraint integration_secrets_owner_type_check;
alter table public.integration_secrets drop constraint integration_secrets_name_check;
alter table public.integration_secrets add constraint integration_secrets_owner_type_check
  check (owner_type in ('automation_connection', 'automation', 'connected_project', 'muse_key'));
alter table public.integration_secrets add constraint integration_secrets_name_check
  check (name in ('api_key', 'events_secret', 'webhook_auth', 'project_token', 'muse_webhook'));

-- ------------------------------------------------ 2. Configurações do Muse
create table public.muse_settings (
  user_id uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  webhook_url text check (webhook_url is null or (webhook_url ~ '^https://' and char_length(webhook_url) <= 500)),
  webhook_enabled boolean not null default false,
  -- app: exclusões/ações em massa só valem depois que o Franklin aprova no Jarvis.
  -- relay: o Muse repassa a frase de confirmação do Franklin (registrada, uso único).
  confirm_mode text not null default 'app' check (confirm_mode in ('app', 'relay')),
  notify_task_hours int not null default 24 check (notify_task_hours between 1 and 168),
  notify_debt_days int not null default 3 check (notify_debt_days between 0 and 60),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger muse_settings_updated_at before update on public.muse_settings
  for each row execute function public.set_updated_at();
alter table public.muse_settings enable row level security;
revoke all on table public.muse_settings from anon, authenticated;
grant select, insert, update on table public.muse_settings to authenticated;
grant all on table public.muse_settings to service_role;
create policy muse_settings_select_own on public.muse_settings for select to authenticated using ((select auth.uid()) = user_id);
create policy muse_settings_insert_own on public.muse_settings for insert to authenticated with check ((select auth.uid()) = user_id);
create policy muse_settings_update_own on public.muse_settings for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

-- ------------------------------------------------ 3. Limite de taxa por chave
create table public.muse_rate_limits (
  key_id uuid not null references public.api_tokens (id) on delete cascade,
  bucket text not null,
  window_start timestamptz not null,
  hits int not null default 0,
  primary key (key_id, bucket, window_start)
);
alter table public.muse_rate_limits enable row level security;
revoke all on table public.muse_rate_limits from anon, authenticated;
grant all on table public.muse_rate_limits to service_role;

create or replace function public.muse_rate_hit(p_key uuid, p_bucket text, p_limit int, p_window int default 60)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_start timestamptz := to_timestamp(floor(extract(epoch from now()) / p_window) * p_window);
  v_hits int;
  v_reset timestamptz := v_start + make_interval(secs => p_window);
begin
  insert into public.muse_rate_limits (key_id, bucket, window_start, hits) values (p_key, p_bucket, v_start, 1)
  on conflict (key_id, bucket, window_start) do update set hits = public.muse_rate_limits.hits + 1
  returning hits into v_hits;
  if random() < 0.02 then
    delete from public.muse_rate_limits where window_start < now() - interval '1 hour';
  end if;
  return jsonb_build_object('allowed', v_hits <= p_limit, 'limit', p_limit, 'remaining', greatest(0, p_limit - v_hits),
    'retry_after', greatest(1, ceil(extract(epoch from (v_reset - now())))::int));
end $$;
revoke all on function public.muse_rate_hit(uuid, text, int, int) from public, anon, authenticated;
grant execute on function public.muse_rate_hit(uuid, text, int, int) to service_role;

-- ------------------------------------------------ 4. Idempotência de escritas
create table public.muse_idempotency (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  key_id uuid references public.api_tokens (id) on delete set null,
  idem_key text not null check (idem_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  status text not null default 'in_progress' check (status in ('in_progress', 'done')),
  response_status int,
  response jsonb,
  confirmation_id uuid,
  started_at timestamptz not null default now(),
  completed_at timestamptz,
  unique (user_id, idem_key)
);
alter table public.muse_idempotency enable row level security;
revoke all on table public.muse_idempotency from anon, authenticated;
grant all on table public.muse_idempotency to service_role;

-- Reserva a chave de idempotência de forma atômica. Estados devolvidos:
--   new | takeover (tentativa anterior sem resposta há mais de p_stale s: refazer é seguro, os ids são determinísticos)
--   replay (devolve a resposta original) | in_progress (outra tentativa em curso) | hash_mismatch (mesma chave, outro conteúdo)
create or replace function public.muse_idem_begin(p_user uuid, p_key uuid, p_idem text, p_hash text, p_stale int default 60)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r public.muse_idempotency; n int;
begin
  insert into public.muse_idempotency (user_id, key_id, idem_key, request_hash) values (p_user, p_key, p_idem, p_hash)
  on conflict (user_id, idem_key) do nothing;
  get diagnostics n = row_count;
  if n = 1 then return jsonb_build_object('state', 'new'); end if;
  select * into r from public.muse_idempotency where user_id = p_user and idem_key = p_idem for update;
  if r.request_hash <> p_hash then return jsonb_build_object('state', 'hash_mismatch'); end if;
  if r.status = 'done' then
    return jsonb_build_object('state', 'replay', 'response_status', r.response_status, 'response', r.response);
  end if;
  if r.started_at < now() - make_interval(secs => p_stale) then
    update public.muse_idempotency set started_at = now() where id = r.id;
    return jsonb_build_object('state', 'takeover', 'confirmation_id', r.confirmation_id);
  end if;
  return jsonb_build_object('state', 'in_progress', 'retry_after', greatest(1, p_stale - extract(epoch from (now() - r.started_at))::int));
end $$;
revoke all on function public.muse_idem_begin(uuid, uuid, text, text, int) from public, anon, authenticated;
grant execute on function public.muse_idem_begin(uuid, uuid, text, text, int) to service_role;

-- ------------------------------------------------ 5. Auditoria (origem "muse")
create table public.muse_audit (
  id uuid primary key,
  user_id uuid not null references auth.users (id) on delete cascade,
  key_id uuid references public.api_tokens (id) on delete set null,
  origin text not null default 'muse',
  action text not null check (char_length(action) <= 60),
  entity_type text,
  entity_id uuid,
  idem_key text,
  summary text not null check (char_length(summary) <= 500),
  -- applied: concluída | pending: resultado DESCONHECIDO (a execução começou e não confirmou) | failed | undone
  status text not null default 'pending' check (status in ('pending', 'applied', 'failed', 'undone')),
  before jsonb,
  after jsonb,
  reversible boolean not null default false,
  error text,
  confirmation_id uuid,
  undone_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index muse_audit_user_idx on public.muse_audit (user_id, created_at desc);
create trigger muse_audit_updated_at before update on public.muse_audit
  for each row execute function public.set_updated_at();
alter table public.muse_audit enable row level security;
revoke all on table public.muse_audit from anon, authenticated;
grant select on table public.muse_audit to authenticated;
grant all on table public.muse_audit to service_role;
create policy muse_audit_select_own on public.muse_audit for select to authenticated using ((select auth.uid()) = user_id);

-- ------------------------------------------------ 6. Confirmações (uso único, presas à ação e ao conteúdo)
create table public.muse_confirmations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  key_id uuid references public.api_tokens (id) on delete set null,
  action text not null check (char_length(action) <= 60),
  content_hash text not null check (content_hash ~ '^[0-9a-f]{64}$'),
  summary text not null check (char_length(summary) <= 500),
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected', 'consumed')),
  approved_via text check (approved_via in ('app', 'relay')),
  user_statement text check (char_length(user_statement) <= 300),
  expires_at timestamptz not null,
  approved_at timestamptz,
  consumed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index muse_confirmations_user_idx on public.muse_confirmations (user_id, created_at desc);
create trigger muse_confirmations_updated_at before update on public.muse_confirmations
  for each row execute function public.set_updated_at();
alter table public.muse_confirmations enable row level security;
revoke all on table public.muse_confirmations from anon, authenticated;
grant select on table public.muse_confirmations to authenticated;
grant update (status) on table public.muse_confirmations to authenticated;
grant all on table public.muse_confirmations to service_role;
create policy muse_confirmations_select_own on public.muse_confirmations for select to authenticated using ((select auth.uid()) = user_id);
create policy muse_confirmations_update_own on public.muse_confirmations for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);

-- No app o Franklin só pode aprovar ou rejeitar uma confirmação pendente e ainda válida.
create or replace function public.muse_confirmation_guard()
returns trigger language plpgsql set search_path = '' as $$
begin
  if current_setting('role', true) = 'authenticated' then
    if old.status <> 'pending' or new.status not in ('approved', 'rejected') then
      raise exception 'transição de confirmação inválida';
    end if;
    if old.expires_at <= now() then
      raise exception 'confirmação expirada';
    end if;
    new.approved_via := case when new.status = 'approved' then 'app' else null end;
    new.approved_at := case when new.status = 'approved' then now() else null end;
  end if;
  return new;
end $$;
create trigger muse_confirmations_guard before update on public.muse_confirmations
  for each row execute function public.muse_confirmation_guard();

-- Consome a confirmação de forma atômica. Só vale uma vez, para a mesma ação e o mesmo conteúdo.
create or replace function public.muse_consume_confirmation(p_id uuid, p_user uuid, p_action text, p_hash text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r public.muse_confirmations;
begin
  update public.muse_confirmations set status = 'consumed', consumed_at = now()
   where id = p_id and user_id = p_user and action = p_action and content_hash = p_hash
     and status = 'approved' and expires_at > now()
  returning * into r;
  if found then return jsonb_build_object('ok', true); end if;
  select * into r from public.muse_confirmations where id = p_id and user_id = p_user;
  if not found then return jsonb_build_object('ok', false, 'reason', 'not_found'); end if;
  if r.action <> p_action or r.content_hash <> p_hash then return jsonb_build_object('ok', false, 'reason', 'mismatch'); end if;
  if r.status = 'consumed' then return jsonb_build_object('ok', false, 'reason', 'already_used'); end if;
  if r.status = 'rejected' then return jsonb_build_object('ok', false, 'reason', 'rejected'); end if;
  if r.expires_at <= now() then return jsonb_build_object('ok', false, 'reason', 'expired'); end if;
  return jsonb_build_object('ok', false, 'reason', 'not_approved');
end $$;
revoke all on function public.muse_consume_confirmation(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.muse_consume_confirmation(uuid, uuid, text, text) to service_role;

-- ------------------------------------------------ 7. Jarvis → Muse: fila de eventos (webhook assinado)
create table public.muse_outbox (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  event_type text not null check (event_type in ('task.due', 'debt.due', 'alert.critical', 'test.ping')),
  correlation_id text not null check (char_length(correlation_id) between 8 and 200),
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'queued' check (status in ('queued', 'sending', 'sent', 'dead', 'cancelled')),
  attempts int not null default 0,
  next_attempt_at timestamptz not null default now(),
  last_error text,
  last_http_status int,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, correlation_id) -- dedupe: o mesmo fato nunca vira dois envios
);
create index muse_outbox_queue_idx on public.muse_outbox (next_attempt_at) where status in ('queued', 'sending');
create trigger muse_outbox_updated_at before update on public.muse_outbox
  for each row execute function public.set_updated_at();
alter table public.muse_outbox enable row level security;
revoke all on table public.muse_outbox from anon, authenticated;
grant select on table public.muse_outbox to authenticated;
grant all on table public.muse_outbox to service_role;
create policy muse_outbox_select_own on public.muse_outbox for select to authenticated using ((select auth.uid()) = user_id);

-- Reivindica envios devidos (sem duplicar entre processos). Envios presos em "sending" há mais de 5 min voltam à fila.
create or replace function public.claim_muse_outbox(p_limit int default 25)
returns setof public.muse_outbox
language plpgsql security definer set search_path = '' as $$
begin
  return query
  update public.muse_outbox o
     set status = 'sending', attempts = o.attempts + 1
   where o.id in (
     select id from public.muse_outbox
      where (status = 'queued' and next_attempt_at <= now())
         or (status = 'sending' and updated_at < now() - interval '5 minutes')
      order by next_attempt_at
      limit greatest(1, least(p_limit, 100))
      for update skip locked)
  returning o.*;
end $$;
revoke all on function public.claim_muse_outbox(int) from public, anon, authenticated;
grant execute on function public.claim_muse_outbox(int) to service_role;

-- ------------------------------------------------ 8. Dívidas (não existiam no Jarvis)
create table public.debts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  creditor text not null check (char_length(creditor) between 1 and 120),
  description text check (char_length(description) <= 300),
  original_amount numeric(12, 2) not null check (original_amount > 0),
  currency text not null default 'BRL' check (currency ~ '^[A-Z]{3}$'),
  due_date date,
  status text not null default 'open' check (status in ('open', 'paid', 'cancelled')),
  project_label text check (char_length(project_label) <= 80),
  source text not null default 'manual' check (source in ('manual', 'ai', 'voice', 'capture', 'muse')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id)
);
create index debts_user_idx on public.debts (user_id, due_date) where status = 'open';

create table public.debt_payments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  debt_id uuid not null,
  amount numeric(12, 2) not null check (amount > 0),
  paid_on date not null default current_date,
  note text check (char_length(note) <= 300),
  source text not null default 'manual' check (source in ('manual', 'ai', 'voice', 'capture', 'muse')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (debt_id, user_id) references public.debts (id, user_id) on delete cascade
);
create index debt_payments_debt_idx on public.debt_payments (debt_id);

-- Pagamento nunca passa do saldo e quita a dívida automaticamente (travado por linha, sem corrida).
create or replace function public.debt_payment_guard()
returns trigger language plpgsql set search_path = '' as $$
declare v_debt public.debts; v_paid numeric;
begin
  select * into v_debt from public.debts where id = new.debt_id and user_id = new.user_id for update;
  if not found then raise exception 'dívida não encontrada'; end if;
  if v_debt.status <> 'open' then raise exception 'dívida não está em aberto'; end if;
  select coalesce(sum(amount), 0) into v_paid from public.debt_payments where debt_id = new.debt_id;
  if v_paid + new.amount > v_debt.original_amount then
    raise exception 'pagamento maior que o saldo da dívida (saldo: %)', v_debt.original_amount - v_paid using errcode = 'P0422';
  end if;
  return new;
end $$;
create trigger debt_payments_guard before insert on public.debt_payments
  for each row execute function public.debt_payment_guard();

create or replace function public.debt_payment_settle()
returns trigger language plpgsql set search_path = '' as $$
begin
  update public.debts d set status = 'paid'
   where d.id = new.debt_id and d.user_id = new.user_id
     and (select coalesce(sum(amount), 0) from public.debt_payments where debt_id = d.id) >= d.original_amount;
  return new;
end $$;
create trigger debt_payments_settle after insert on public.debt_payments
  for each row execute function public.debt_payment_settle();

-- Andamento de projeto (registro do que foi feito, com progresso opcional).
create table public.project_updates (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  project_id uuid not null,
  note text not null check (char_length(note) between 1 and 2000),
  progress int check (progress between 0 and 100),
  source text not null default 'manual' check (source in ('manual', 'ai', 'voice', 'capture', 'muse')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (project_id, user_id) references public.projects (id, user_id) on delete cascade
);
create index project_updates_idx on public.project_updates (project_id, created_at desc);

do $$
declare t text;
begin
  foreach t in array array['debts', 'debt_payments', 'project_updates'] loop
    execute format('create trigger %I before update on public.%I for each row execute function public.set_updated_at()', t || '_updated_at', t);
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

-- ------------------------------------------------ 9. Cadastro público fechado
-- Se já existe um dono quando esta migration é aplicada (produção), o cadastro de novas contas fecha na hora:
-- o login do dono continua normal, mas ninguém mais cria conta (cadastro, link mágico ou OAuth).
-- Num banco novo e vazio (instalação nova, testes) nasce aberto; depois de criar a sua conta, feche com:
--   select public.set_signups_locked(true);
create table public.owner_lock (
  singleton boolean primary key default true check (singleton),
  locked boolean not null default false,
  locked_at timestamptz
);
insert into public.owner_lock (locked, locked_at)
  select exists (select 1 from auth.users), case when exists (select 1 from auth.users) then now() end;
alter table public.owner_lock enable row level security;
revoke all on table public.owner_lock from anon, authenticated;
grant all on table public.owner_lock to service_role;

-- O bloqueio vale para o serviço de autenticação (supabase_auth_admin), que é quem cria contas.
create or replace function public.enforce_single_owner()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if session_user = 'supabase_auth_admin' and exists (select 1 from public.owner_lock where locked) then
    raise exception 'cadastro fechado: este JARVIS é de uso pessoal' using errcode = 'P0403';
  end if;
  return new;
end $$;
revoke all on function public.enforce_single_owner() from public, anon, authenticated;
create trigger jarvis_single_owner before insert on auth.users for each row execute function public.enforce_single_owner();

create or replace function public.set_signups_locked(p_locked boolean)
returns void language sql security definer set search_path = '' as $$
  update public.owner_lock set locked = p_locked, locked_at = case when p_locked then now() end;
$$;
revoke all on function public.set_signups_locked(boolean) from public, anon, authenticated;
grant execute on function public.set_signups_locked(boolean) to service_role;

-- ------------------------------------------------ 10. Tetos rígidos de custo (TTS e transcrição)
alter table public.ai_usage
  add column tts_chars bigint not null default 0,
  add column stt_requests int not null default 0,
  add column stt_bytes bigint not null default 0;

-- Reserva consumo diário de forma atômica: só incrementa se não ultrapassar o teto. Valor negativo devolve (estorno).
create or replace function public.usage_reserve(p_user uuid, p_field text, p_amount bigint, p_cap bigint)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_day date := (now() at time zone 'utc')::date; v_ok int;
begin
  if p_field not in ('tts_chars', 'stt_requests', 'stt_bytes') then raise exception 'campo de consumo inválido'; end if;
  insert into public.ai_usage (user_id, day) values (p_user, v_day) on conflict (user_id, day) do nothing;
  if p_amount < 0 then
    execute format('update public.ai_usage set %1$I = greatest(0, %1$I + $1) where user_id = $2 and day = $3', p_field) using p_amount, p_user, v_day;
    return true;
  end if;
  execute format('update public.ai_usage set %1$I = %1$I + $1 where user_id = $2 and day = $3 and %1$I + $1 <= $4 returning 1', p_field)
    into v_ok using p_amount, p_user, v_day, p_cap;
  return v_ok is not null;
end $$;
revoke all on function public.usage_reserve(uuid, text, bigint, bigint) from public, anon, authenticated;
grant execute on function public.usage_reserve(uuid, text, bigint, bigint) to service_role;

-- ------------------------------------------------ 11. Limpeza
create or replace function public.muse_purge()
returns void language sql security definer set search_path = '' as $$
  delete from public.muse_idempotency where started_at < now() - interval '7 days';
  delete from public.muse_confirmations where expires_at < now() - interval '30 days';
  delete from public.muse_outbox where status in ('sent', 'dead', 'cancelled') and created_at < now() - interval '30 days';
$$;
revoke all on function public.muse_purge() from public, anon, authenticated;
grant execute on function public.muse_purge() to service_role;
