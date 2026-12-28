-- Antecedência dos avisos de compromissos recorrentes: opcional, com limites e protegida por RLS.
begin;
insert into auth.users (id, email, raw_user_meta_data) values
  ('33333333-3333-3333-3333-333333333331', 'dono-lembrete@exemplo.com', '{}'),
  ('33333333-3333-3333-3333-333333333332', 'outro-lembrete@exemplo.com', '{}');
set local role authenticated;
select set_config('request.jwt.claim.sub', '33333333-3333-3333-3333-333333333331', true) \g /dev/null
insert into public.reminders (title, remind_at) values ('Comum', '2026-11-20 11:30Z');
insert into public.reminders (title, remind_at, entity_type, minutes_before) values ('Reunião', '2026-11-23 11:45Z', 'event', 15);
do $$ begin
  assert (select minutes_before is null from public.reminders where title = 'Comum'), 'lembrete comum não deve ter antecedência';
  begin
    insert into public.reminders (title, remind_at, minutes_before) values ('Inválido', now(), -1);
    assert false, 'antecedência negativa deveria ser recusada';
  exception when check_violation then null;
  end;
end $$;
select set_config('request.jwt.claim.sub', '33333333-3333-3333-3333-333333333332', true) \g /dev/null
do $$ begin
  assert (select count(*) from public.reminders) = 0, 'VAZAMENTO: outra conta vê os lembretes';
end $$;
rollback;
\echo TESTES DE LEMBRETES RECORRENTES PASSARAM
