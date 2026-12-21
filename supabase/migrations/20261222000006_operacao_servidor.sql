-- =====================================================================
-- Operação do servidor sem passos manuais. ADITIVA. Reversão: supabase/rollback/20261222000006_down.sql
-- Dono da conta e segredo do cron ficam no Vault do projeto (nunca no repositório, que é público):
--   muse_owner_id  uuid da única conta autorizada a usar a integração com o Muse
--   project_url    https://<ref>.supabase.co
--   cron_secret    segredo aleatório que autentica o cron em process-reminders
-- Sem esses segredos nada é liberado nem agendado (falha fechada).
-- =====================================================================
alter table public.owner_lock add column owner_id uuid references auth.users (id) on delete set null;

create or replace function public.vault_value(p_name text)
returns text language plpgsql security definer set search_path = '' as $$
declare v text;
begin
  if to_regclass('vault.decrypted_secrets') is null then return null; end if;
  execute 'select decrypted_secret from vault.decrypted_secrets where name = $1' into v using p_name;
  return v;
end $$;
-- Uso interno: nem o service_role lê o cofre por aqui.
revoke all on function public.vault_value(text) from public, anon, authenticated, service_role;

update public.owner_lock set owner_id = (select u.id from auth.users u where u.id::text = lower(btrim(public.vault_value('muse_owner_id'))));

create or replace function public.muse_owner_id()
returns uuid language sql stable security definer set search_path = '' as $$
  select owner_id from public.owner_lock;
$$;
revoke all on function public.muse_owner_id() from public, anon, authenticated;
grant execute on function public.muse_owner_id() to service_role;

-- Confere o segredo sem nunca devolvê-lo.
create or replace function public.check_cron_secret(p_secret text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v text := public.vault_value('cron_secret');
begin
  if v is null or length(v) < 32 or p_secret is null then return false; end if;
  return sha256(convert_to(v, 'UTF8')) = sha256(convert_to(p_secret, 'UTF8'));
end $$;
revoke all on function public.check_cron_secret(text) from public, anon, authenticated;
grant execute on function public.check_cron_secret(text) to service_role;

-- Agendamento por minuto (lembretes, fila de automações e avisos ao Muse). Só onde o cofre já está preenchido.
do $$
begin
  if public.vault_value('project_url') is null or public.vault_value('cron_secret') is null then
    raise notice 'Cron não agendado: preencha project_url e cron_secret no Vault (ver supabase/setup/cron.sql).';
    return;
  end if;
  create extension if not exists pg_cron;
  create extension if not exists pg_net;
  perform cron.schedule('jarvis-process-reminders', '* * * * *', $job$
    select net.http_post(
      url := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url') || '/functions/v1/process-reminders',
      headers := jsonb_build_object('Content-Type', 'application/json',
        'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')),
      body := '{}'::jsonb,
      timeout_milliseconds := 25000
    );
  $job$);
end $$;
