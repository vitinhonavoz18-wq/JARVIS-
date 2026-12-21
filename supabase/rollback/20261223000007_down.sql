-- Reverte 20261223000007: remove as tarefas delegadas e o histórico delas.
drop function if exists public.muse_expire_jobs();
drop table if exists public.muse_job_events;
drop table if exists public.muse_jobs;
drop function if exists public.muse_job_track();
drop function if exists public.muse_job_guard();
delete from public.muse_outbox where event_type in ('job.requested', 'job.updated');
alter table public.muse_outbox drop constraint if exists muse_outbox_event_type_check;
alter table public.muse_outbox add constraint muse_outbox_event_type_check
  check (event_type in ('task.due', 'debt.due', 'alert.critical', 'test.ping'));
