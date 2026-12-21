\o /dev/null
\set ON_ERROR_STOP on
-- Delegação Jarvis → Muse: transições, aprovação, antiloop, histórico, fila e isolamento.
begin;
insert into auth.users (id, email) values
  ('5b5b5b5b-5555-4555-8555-555555555555', 'dono-jobs@exemplo.com'), ('6b6b6b6b-6666-4666-8666-666666666666', 'intruso-jobs@exemplo.com');
insert into public.muse_settings (user_id, webhook_url, webhook_enabled) values ('5b5b5b5b-5555-4555-8555-555555555555', 'https://muse.example.com/h', true);
create function pg_temp.recusa(q text) returns void language plpgsql as $$
begin
  begin execute q; exception when others then return; end;
  raise exception 'deveria recusar: %', q;
end $$;
do $$
declare u uuid := '5b5b5b5b-5555-4555-8555-555555555555'; j uuid := '5b000000-0000-4000-8000-000000000001';
begin
  insert into public.muse_jobs (id, user_id, title, instructions) values (j, u, 'Pesquisar', 'Compare três fornecedores');
  assert (select count(*) = 1 from public.muse_outbox where user_id = u and event_type = 'job.requested' and payload->>'instructions' = 'Compare três fornecedores'), 'pedido na fila';
  update public.muse_jobs set status = 'running', last_actor = 'muse', progress = 10 where id = j;
  assert (select count(*) = 1 from public.muse_outbox where user_id = u), 'o Muse não recebe eco do que ele informou';
  update public.muse_jobs set status = 'waiting_approval', last_actor = 'muse', message = 'Posso contratar?' where id = j;
  perform pg_temp.recusa(format('update public.muse_jobs set status = ''running'', last_actor = ''muse'' where id = %L', j));
  perform pg_temp.recusa(format('update public.muse_jobs set status = ''succeeded'', last_actor = ''muse'' where id = %L', j));
  update public.muse_jobs set status = 'running', last_actor = 'user', message = 'Aprovado' where id = j;
  assert (select count(*) = 1 from public.muse_outbox where user_id = u and event_type = 'job.updated'), 'aprovação avisada ao Muse';
  update public.muse_jobs set status = 'succeeded', last_actor = 'muse', result = 'Fornecedor B' where id = j;
  assert (select finished_at is not null from public.muse_jobs where id = j), 'data de término';
  perform pg_temp.recusa(format('update public.muse_jobs set status = ''running'', last_actor = ''user'' where id = %L', j));
  assert (select count(*) = 5 from public.muse_job_events where job_id = j), 'histórico completo';
  assert (select count(*) = 2 from public.alerts where user_id = u and source = 'muse'), 'dono avisado';
  assert not exists (select 1 from public.alerts where user_id = u and severity = 'critical'), 'aviso nunca volta ao Muse (antiloop)';
  -- prazo, recuperação e reenvio
  insert into public.muse_jobs (id, user_id, title, instructions, deadline_at) values ('5b000000-0000-4000-8000-000000000002', u, 'Lenta', 'x', now() - interval '1 minute');
  assert public.muse_expire_jobs() = 1, 'expira';
  perform pg_temp.recusa('update public.muse_jobs set status = ''queued'', attempt = 2, last_actor = ''muse'' where id = ''5b000000-0000-4000-8000-000000000002''');
  update public.muse_jobs set status = 'queued', attempt = 2, last_actor = 'user', deadline_at = now() + interval '1 day' where id = '5b000000-0000-4000-8000-000000000002';
  assert (select message is null and finished_at is null from public.muse_jobs where id = '5b000000-0000-4000-8000-000000000002'), 'reenvio limpo';
  perform pg_temp.recusa('update public.muse_jobs set instructions = ''outra coisa'' where id = ''5b000000-0000-4000-8000-000000000002''');
  -- teto
  insert into public.muse_jobs (user_id, title, instructions) select u, 't' || g, 'x' from generate_series(1, 19) g;
  perform pg_temp.recusa(format('insert into public.muse_jobs (user_id, title, instructions) values (%L, ''t'', ''x'')', u));
end $$;
set local role authenticated;
select set_config('request.jwt.claim.sub', '6b6b6b6b-6666-4666-8666-666666666666', true);
do $$ begin
  assert (select count(*) from public.muse_jobs) = 0 and (select count(*) from public.muse_job_events) = 0, 'isolamento entre usuários';
end $$;
select set_config('request.jwt.claim.sub', '5b5b5b5b-5555-4555-8555-555555555555', true);
do $$ begin
  assert (select count(*) from public.muse_jobs) = 21, 'dono lê';
  perform pg_temp.recusa('update public.muse_jobs set status = ''cancelled''');
  perform pg_temp.recusa('insert into public.muse_jobs (user_id, title, instructions) values (''5b5b5b5b-5555-4555-8555-555555555555'', ''t'', ''x'')');
  perform pg_temp.recusa('select public.muse_expire_jobs()');
end $$;
reset role;
rollback;
\o
\echo TESTES DA DELEGAÇÃO AO MUSE PASSARAM
