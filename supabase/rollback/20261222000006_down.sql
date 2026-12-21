-- Reverte 20261222000006. As extensões pg_cron/pg_net e os segredos do Vault são mantidos.
do $$ begin
  if to_regclass('cron.job') is not null then
    perform cron.unschedule(jobid) from cron.job where jobname = 'jarvis-process-reminders';
  end if;
end $$;
drop function if exists public.check_cron_secret(text);
drop function if exists public.muse_owner_id();
drop function if exists public.vault_value(text);
alter table public.owner_lock drop column if exists owner_id;
