-- Reverte a migration 20261221000005 (integração com o Muse). Remove SOMENTE o que ela criou.
-- ATENÇÃO: apaga chaves do Muse, auditoria, dívidas e andamentos de projeto. Faça backup antes.
drop trigger if exists jarvis_single_owner on auth.users;
drop function if exists public.enforce_single_owner();
drop function if exists public.set_signups_locked(boolean);
drop table if exists public.owner_lock;

drop function if exists public.muse_purge();
drop function if exists public.usage_reserve(uuid, text, bigint, bigint);
alter table public.ai_usage drop column if exists tts_chars, drop column if exists stt_requests, drop column if exists stt_bytes;

drop table if exists public.project_updates, public.debt_payments, public.debts;
drop function if exists public.debt_payment_guard();
drop function if exists public.debt_payment_settle();

drop function if exists public.claim_muse_outbox(int);
drop table if exists public.muse_outbox;
drop function if exists public.muse_consume_confirmation(uuid, uuid, text, text);
drop table if exists public.muse_confirmations;
drop function if exists public.muse_confirmation_guard();
drop table if exists public.muse_audit;
drop function if exists public.muse_idem_begin(uuid, uuid, text, text, int);
drop table if exists public.muse_idempotency;
drop function if exists public.muse_rate_hit(uuid, text, int, int);
drop table if exists public.muse_rate_limits;
drop table if exists public.muse_settings;

delete from public.integration_secrets where owner_type = 'muse_key' or name = 'muse_webhook';
alter table public.integration_secrets drop constraint integration_secrets_owner_type_check;
alter table public.integration_secrets drop constraint integration_secrets_name_check;
alter table public.integration_secrets add constraint integration_secrets_owner_type_check
  check (owner_type in ('automation_connection', 'automation', 'connected_project'));
alter table public.integration_secrets add constraint integration_secrets_name_check
  check (name in ('api_key', 'events_secret', 'webhook_auth', 'project_token'));

drop function if exists public.use_muse_key(text);
delete from public.api_tokens where kind = 'muse';
drop policy api_tokens_insert_own on public.api_tokens;
create policy api_tokens_insert_own on public.api_tokens for insert to authenticated with check ((select auth.uid()) = user_id);
alter table public.api_tokens drop constraint api_tokens_muse_rules;
alter table public.api_tokens drop column kind, drop column scopes, drop column expires_at;

create or replace function public.enforce_api_token_limit()
returns trigger language plpgsql set search_path = '' as $$
begin
  if (select count(*) from public.api_tokens where user_id = new.user_id and revoked_at is null) >= 10 then
    raise exception 'limite de 10 chaves ativas atingido';
  end if;
  return new;
end $$;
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
   where token_hash = p_hash and revoked_at is null
  returning user_id, uses_count into v_user, v_count;
  if v_user is null then
    return null;
  end if;
  if v_count > p_daily_limit then
    raise exception 'limite diário de comandos atingido' using errcode = 'P0429';
  end if;
  return v_user;
end $$;
