-- =====================================================================
-- Delegação de tarefas do Jarvis ao Muse. ADITIVA. Reversão: supabase/rollback/20261223000007_down.sql
-- Reaproveita muse_outbox (fila, assinatura, retry), alerts (avisos no app) e muse_settings.
-- Antiloop: só o app do dono cria tarefas (a API do Muse não tem rota de criação), os avisos gerados
-- aqui nunca são "critical" (não voltam ao Muse) e há teto de tarefas ativas e por dia no banco.
-- =====================================================================
create table public.muse_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  title text not null check (char_length(title) between 1 and 160),
  instructions text not null check (char_length(instructions) between 1 and 4000),
  origin text not null default 'app' check (origin in ('app', 'assistant')),
  status text not null default 'queued' check (status in ('queued', 'running', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'expired')),
  attempt int not null default 1 check (attempt between 1 and 5),
  progress int check (progress between 0 and 100),
  message text check (char_length(message) <= 1000),
  result text check (char_length(result) <= 20000),
  last_actor text not null default 'user' check (last_actor in ('user', 'muse', 'system')),
  deadline_at timestamptz not null default now() + interval '24 hours',
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id)
);
create index muse_jobs_user_idx on public.muse_jobs (user_id, created_at desc);
create index muse_jobs_deadline_idx on public.muse_jobs (deadline_at) where status in ('queued', 'running', 'waiting_approval');

create table public.muse_job_events (
  id bigint generated always as identity primary key,
  job_id uuid not null,
  user_id uuid not null,
  attempt int not null,
  status text not null,
  actor text not null,
  progress int,
  message text,
  created_at timestamptz not null default now(),
  foreign key (job_id, user_id) references public.muse_jobs (id, user_id) on delete cascade
);
create index muse_job_events_job_idx on public.muse_job_events (job_id, id);

-- Só leitura no app; toda mudança passa pelo servidor.
do $$
declare t text;
begin
  foreach t in array array['muse_jobs', 'muse_job_events'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on table public.%I from anon, authenticated', t);
    execute format('grant select on table public.%I to authenticated', t);
    execute format('grant all on table public.%I to service_role', t);
    execute format('create policy %I on public.%I for select to authenticated using ((select auth.uid()) = user_id)', t || '_select_own', t);
  end loop;
end $$;

alter table public.muse_outbox drop constraint muse_outbox_event_type_check;
alter table public.muse_outbox add constraint muse_outbox_event_type_check
  check (event_type in ('task.due', 'debt.due', 'alert.critical', 'test.ping', 'job.requested', 'job.updated'));

-- Regras de transição e tetos valem no banco, para qualquer chamador.
create or replace function public.muse_job_guard()
returns trigger language plpgsql set search_path = '' as $$
declare v_ok boolean;
begin
  if tg_op = 'INSERT' then
    perform pg_advisory_xact_lock(hashtextextended('muse_jobs:' || new.user_id::text, 0));
    if new.status <> 'queued' or new.attempt <> 1 then raise exception 'a tarefa deve começar na fila'; end if;
    if (select count(*) from public.muse_jobs where user_id = new.user_id and status in ('queued', 'running', 'waiting_approval')) >= 20 then
      raise exception 'limite de 20 tarefas ativas com o Muse atingido';
    end if;
    if (select count(*) from public.muse_jobs where user_id = new.user_id and created_at > now() - interval '24 hours') >= 50 then
      raise exception 'limite diário de 50 tarefas para o Muse atingido';
    end if;
    return new;
  end if;

  if new.user_id <> old.user_id or new.title <> old.title or new.instructions <> old.instructions or new.origin <> old.origin then
    raise exception 'o conteúdo de uma tarefa delegada não pode ser alterado';
  end if;
  new.updated_at := now();
  v_ok := case old.status
    when 'queued' then new.status in ('running', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'expired')
    when 'running' then new.status in ('running', 'waiting_approval', 'succeeded', 'failed', 'cancelled', 'expired')
    when 'waiting_approval' then new.status in ('running', 'failed', 'cancelled', 'expired')
    when 'failed' then new.status = 'queued'
    when 'expired' then new.status = 'queued'
    else false end;
  if not v_ok then raise exception 'a tarefa está “%” e não pode passar para “%”', old.status, new.status; end if;

  -- Liberar um passo crítico, cancelar e reenviar são decisões do dono.
  if (old.status = 'waiting_approval' and new.status = 'running') or new.status in ('cancelled', 'queued') then
    if new.last_actor <> 'user' then raise exception 'só o dono pode aprovar, cancelar ou reenviar a tarefa'; end if;
  end if;
  if new.status = 'queued' then
    if new.attempt <> old.attempt + 1 then raise exception 'reenvio exige nova tentativa'; end if;
    new.progress := null; new.message := null; new.result := null; new.finished_at := null;
  elsif new.attempt <> old.attempt then
    raise exception 'tentativa inválida';
  end if;
  if new.status in ('succeeded', 'failed', 'cancelled', 'expired') then new.finished_at := now(); end if;
  return new;
end $$;
create trigger muse_jobs_guard before insert or update on public.muse_jobs for each row execute function public.muse_job_guard();

-- Histórico, aviso ao dono e envio ao Muse na MESMA transação da mudança (nada se perde no meio).
create or replace function public.muse_job_track()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_event bigint; v_type text; v_title text;
begin
  insert into public.muse_job_events (job_id, user_id, attempt, status, actor, progress, message)
  values (new.id, new.user_id, new.attempt, new.status, new.last_actor, new.progress, new.message) returning id into v_event;

  if new.status = 'queued' then v_type := 'job.requested';
  elsif new.last_actor <> 'muse' then v_type := 'job.updated'; -- o Muse não recebe de volta o que ele mesmo informou
  end if;
  if v_type is not null and exists (select 1 from public.muse_settings where user_id = new.user_id and webhook_enabled and webhook_url is not null) then
    insert into public.muse_outbox (user_id, event_type, correlation_id, payload)
    values (new.user_id, v_type, v_type || ':' || new.id || ':' || v_event,
      jsonb_build_object('job_id', new.id, 'attempt', new.attempt, 'status', new.status, 'title', new.title, 'message', new.message, 'deadline_at', new.deadline_at)
      || case when v_type = 'job.requested' then jsonb_build_object('instructions', new.instructions) else '{}'::jsonb end);
  end if;

  if tg_op = 'UPDATE' and new.status is distinct from old.status then
    v_title := case new.status
      when 'succeeded' then 'O Muse concluiu: '
      when 'failed' then 'O Muse não conseguiu concluir: '
      when 'waiting_approval' then 'O Muse precisa da sua aprovação: '
      when 'expired' then 'O Muse não respondeu no prazo: ' end;
    if v_title is not null then
      insert into public.alerts (user_id, severity, title, body, source, link)
      values (new.user_id, case when new.status = 'succeeded' then 'info' else 'warning' end, left(v_title || new.title, 200), left(new.message, 500), 'muse', '/configuracoes');
    end if;
  end if;
  return new;
end $$;
revoke all on function public.muse_job_track() from public, anon, authenticated;
create trigger muse_jobs_track after insert or update on public.muse_jobs for each row execute function public.muse_job_track();

create or replace function public.muse_expire_jobs()
returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  update public.muse_jobs set status = 'expired', last_actor = 'system', message = 'Prazo encerrado sem resultado do Muse. O que ele chegou a fazer é desconhecido.'
   where status in ('queued', 'running', 'waiting_approval') and deadline_at < now();
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.muse_expire_jobs() from public, anon, authenticated;
grant execute on function public.muse_expire_jobs() to service_role;
