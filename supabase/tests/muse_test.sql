\o /dev/null
\set ON_ERROR_STOP on
-- Testes da integração com o Muse: chaves, escopos, expiração, idempotência, confirmações,
-- dívidas, auditoria, fila de webhook, tetos de custo, cadastro fechado e isolamento (RLS).
insert into auth.users (id, email) values
  ('55555555-5555-5555-5555-555555555555', 'franklin-muse@exemplo.com'),
  ('66666666-6666-6666-6666-666666666666', 'intruso-muse@exemplo.com');

-- ---------------------------------------------------------------- chaves
set role authenticated;
select set_config('request.jwt.claim.sub', '55555555-5555-5555-5555-555555555555', false);
-- O app NÃO consegue criar chave do Muse (só o servidor).
do $$ begin
  begin
    insert into public.api_tokens (name, token_hash, token_prefix, kind, scopes, expires_at)
    values ('forjada', repeat('a', 64), 'jmu_abcd', 'muse', '{jarvis:write}', now() + interval '1 day');
    raise exception 'app criou chave do Muse';
  exception when insufficient_privilege or check_violation then null;
  end;
end $$;
reset role;

-- Servidor cria; as regras do banco recusam escopo inválido, vazio ou sem validade.
do $$ begin
  begin
    insert into public.api_tokens (user_id, name, token_hash, token_prefix, kind, scopes, expires_at)
    values ('55555555-5555-5555-5555-555555555555', 'x', repeat('b', 64), 'jmu_bbbb', 'muse', '{jarvis:admin}', now() + interval '1 day');
    raise exception 'escopo inválido aceito';
  exception when check_violation then null; end;
  begin
    insert into public.api_tokens (user_id, name, token_hash, token_prefix, kind, scopes, expires_at)
    values ('55555555-5555-5555-5555-555555555555', 'x', repeat('b', 64), 'jmu_bbbb', 'muse', '{}', now() + interval '1 day');
    raise exception 'escopo vazio aceito';
  exception when check_violation then null; end;
  begin
    insert into public.api_tokens (user_id, name, token_hash, token_prefix, kind, scopes)
    values ('55555555-5555-5555-5555-555555555555', 'x', repeat('b', 64), 'jmu_bbbb', 'muse', '{jarvis:read}');
    raise exception 'chave sem validade aceita';
  exception when check_violation then null; end;
end $$;

insert into public.api_tokens (id, user_id, name, token_hash, token_prefix, kind, scopes, expires_at) values
  ('aaaa5555-0000-0000-0000-000000000001', '55555555-5555-5555-5555-555555555555', 'Muse leitura', repeat('1', 64), 'jmu_1111', 'muse', '{jarvis:read}', now() + interval '30 days'),
  ('aaaa5555-0000-0000-0000-000000000002', '55555555-5555-5555-5555-555555555555', 'Muse expirada', repeat('2', 64), 'jmu_2222', 'muse', '{jarvis:read}', now() - interval '1 minute'),
  ('aaaa5555-0000-0000-0000-000000000003', '55555555-5555-5555-5555-555555555555', 'Muse revogada', repeat('3', 64), 'jmu_3333', 'muse', '{jarvis:read,jarvis:write}', now() + interval '30 days');
update public.api_tokens set revoked_at = now() where id = 'aaaa5555-0000-0000-0000-000000000003';
insert into public.api_tokens (user_id, name, token_hash, token_prefix) values
  ('55555555-5555-5555-5555-555555555555', 'Atalho iPhone', repeat('4', 64), 'jfv_4444');

do $$ declare r jsonb; begin
  r := public.use_muse_key(repeat('1', 64));
  assert r->>'status' = 'ok' and r->>'user_id' = '55555555-5555-5555-5555-555555555555', 'chave válida recusada';
  assert r->'scopes' = '["jarvis:read"]'::jsonb, 'escopos incorretos';
  assert (select last_used_at from public.api_tokens where id = 'aaaa5555-0000-0000-0000-000000000001') is not null, 'último uso não registrado';
  assert public.use_muse_key(repeat('2', 64))->>'status' = 'expired', 'chave expirada aceita';
  assert public.use_muse_key(repeat('3', 64))->>'status' = 'revoked', 'chave revogada aceita';
  assert public.use_muse_key(repeat('9', 64))->>'status' = 'invalid', 'chave inexistente aceita';
  -- chave de atalho não vale para o Muse, e a do Muse não vale para o comando de voz
  assert public.use_muse_key(repeat('4', 64))->>'status' = 'invalid', 'chave de atalho aceita pelo Muse';
  assert public.use_api_token(repeat('1', 64)) is null, 'chave do Muse aceita pelo comando de voz';
  assert public.use_api_token(repeat('4', 64)) = '55555555-5555-5555-5555-555555555555', 'chave de atalho deixou de funcionar';
  -- revogação é imediata
  update public.api_tokens set revoked_at = now() where id = 'aaaa5555-0000-0000-0000-000000000001';
  assert public.use_muse_key(repeat('1', 64))->>'status' = 'revoked', 'revogação não foi imediata';
end $$;

-- ---------------------------------------------------------------- taxa
do $$ declare r jsonb; begin
  r := public.muse_rate_hit('aaaa5555-0000-0000-0000-000000000003', 'read', 2, 60);
  assert (r->>'allowed')::boolean, '1ª chamada recusada';
  r := public.muse_rate_hit('aaaa5555-0000-0000-0000-000000000003', 'read', 2, 60);
  assert (r->>'allowed')::boolean and (r->>'remaining')::int = 0, '2ª chamada incorreta';
  r := public.muse_rate_hit('aaaa5555-0000-0000-0000-000000000003', 'read', 2, 60);
  assert not (r->>'allowed')::boolean and (r->>'retry_after')::int >= 1, 'limite não aplicado';
  r := public.muse_rate_hit('aaaa5555-0000-0000-0000-000000000003', 'write', 2, 60);
  assert (r->>'allowed')::boolean, 'limites devem ser separados por tipo';
end $$;

-- ---------------------------------------------------------------- idempotência
do $$ declare r jsonb; h1 text := repeat('c', 64); h2 text := repeat('d', 64); begin
  r := public.muse_idem_begin('55555555-5555-5555-5555-555555555555', 'aaaa5555-0000-0000-0000-000000000003', 'idem-key-0001', h1);
  assert r->>'state' = 'new', 'primeira chamada deveria ser nova';
  r := public.muse_idem_begin('55555555-5555-5555-5555-555555555555', 'aaaa5555-0000-0000-0000-000000000003', 'idem-key-0001', h1);
  assert r->>'state' = 'in_progress', 'repetição durante a execução deveria aguardar';
  r := public.muse_idem_begin('55555555-5555-5555-5555-555555555555', 'aaaa5555-0000-0000-0000-000000000003', 'idem-key-0001', h2);
  assert r->>'state' = 'hash_mismatch', 'mesma chave com outro conteúdo deveria ser recusada';
  update public.muse_idempotency set status = 'done', response_status = 201, response = '{"ok":true}'::jsonb where idem_key = 'idem-key-0001';
  r := public.muse_idem_begin('55555555-5555-5555-5555-555555555555', 'aaaa5555-0000-0000-0000-000000000003', 'idem-key-0001', h1);
  assert r->>'state' = 'replay' and (r->>'response_status')::int = 201 and r->'response' = '{"ok":true}'::jsonb, 'replay incorreto';
  -- tentativa antiga sem resposta: refazer é permitido (takeover)
  r := public.muse_idem_begin('55555555-5555-5555-5555-555555555555', 'aaaa5555-0000-0000-0000-000000000003', 'idem-key-0002', h1);
  update public.muse_idempotency set started_at = now() - interval '5 minutes' where idem_key = 'idem-key-0002';
  r := public.muse_idem_begin('55555555-5555-5555-5555-555555555555', 'aaaa5555-0000-0000-0000-000000000003', 'idem-key-0002', h1);
  assert r->>'state' = 'takeover', 'takeover não liberado';
  -- a chave é por usuário
  r := public.muse_idem_begin('66666666-6666-6666-6666-666666666666', null, 'idem-key-0001', h1);
  assert r->>'state' = 'new', 'idempotência vazou entre usuários';
  begin
    perform public.muse_idem_begin('55555555-5555-5555-5555-555555555555', null, 'curta', h1);
    raise exception 'chave de idempotência curta aceita';
  exception when check_violation then null; end;
end $$;

-- ---------------------------------------------------------------- confirmações
insert into public.muse_confirmations (id, user_id, action, content_hash, summary, expires_at) values
  ('cccc5555-0000-0000-0000-000000000001', '55555555-5555-5555-5555-555555555555', 'tasks.delete', repeat('e', 64), 'Excluir tarefa X', now() + interval '10 minutes'),
  ('cccc5555-0000-0000-0000-000000000002', '55555555-5555-5555-5555-555555555555', 'tasks.delete', repeat('e', 64), 'Excluir tarefa Y', now() - interval '1 minute');

do $$ begin
  -- sem aprovação, não consome
  assert public.muse_consume_confirmation('cccc5555-0000-0000-0000-000000000001', '55555555-5555-5555-5555-555555555555', 'tasks.delete', repeat('e', 64))->>'reason' = 'not_approved', 'consumiu sem aprovação';
end $$;

set role authenticated;
select set_config('request.jwt.claim.sub', '55555555-5555-5555-5555-555555555555', false);
do $$ begin
  -- o dono vê e aprova no app
  assert (select count(*) from public.muse_confirmations) = 2, 'dono não vê confirmações';
  update public.muse_confirmations set status = 'approved' where id = 'cccc5555-0000-0000-0000-000000000001';
  assert (select approved_via from public.muse_confirmations where id = 'cccc5555-0000-0000-0000-000000000001') = 'app', 'aprovação não registrada como app';
  -- não pode aprovar o que expirou, nem forçar "consumed", nem alterar outras colunas
  begin
    update public.muse_confirmations set status = 'approved' where id = 'cccc5555-0000-0000-0000-000000000002';
    raise exception 'aprovou confirmação expirada';
  exception when others then if sqlerrm = 'aprovou confirmação expirada' then raise; end if; end;
  begin
    update public.muse_confirmations set status = 'consumed' where id = 'cccc5555-0000-0000-0000-000000000001';
    raise exception 'app forçou consumed';
  exception when others then if sqlerrm = 'app forçou consumed' then raise; end if; end;
  begin
    update public.muse_confirmations set content_hash = repeat('f', 64) where id = 'cccc5555-0000-0000-0000-000000000001';
    raise exception 'app alterou o conteúdo confirmado';
  exception when insufficient_privilege then null; end;
end $$;
reset role;

do $$ begin
  -- ação diferente / conteúdo diferente não consomem
  assert public.muse_consume_confirmation('cccc5555-0000-0000-0000-000000000001', '55555555-5555-5555-5555-555555555555', 'tasks.bulk', repeat('e', 64))->>'reason' = 'mismatch', 'confirmação serviu para outra ação';
  assert public.muse_consume_confirmation('cccc5555-0000-0000-0000-000000000001', '55555555-5555-5555-5555-555555555555', 'tasks.delete', repeat('0', 64))->>'reason' = 'mismatch', 'confirmação serviu para outro conteúdo';
  -- outro usuário não consome
  assert public.muse_consume_confirmation('cccc5555-0000-0000-0000-000000000001', '66666666-6666-6666-6666-666666666666', 'tasks.delete', repeat('e', 64))->>'reason' = 'not_found', 'confirmação serviu para outro usuário';
  -- uso único
  assert (public.muse_consume_confirmation('cccc5555-0000-0000-0000-000000000001', '55555555-5555-5555-5555-555555555555', 'tasks.delete', repeat('e', 64))->>'ok')::boolean, 'não consumiu a confirmação aprovada';
  assert public.muse_consume_confirmation('cccc5555-0000-0000-0000-000000000001', '55555555-5555-5555-5555-555555555555', 'tasks.delete', repeat('e', 64))->>'reason' = 'already_used', 'confirmação usada duas vezes';
  -- expirada
  update public.muse_confirmations set status = 'approved' where id = 'cccc5555-0000-0000-0000-000000000002';
  assert public.muse_consume_confirmation('cccc5555-0000-0000-0000-000000000002', '55555555-5555-5555-5555-555555555555', 'tasks.delete', repeat('e', 64))->>'reason' = 'expired', 'confirmação expirada consumida';
end $$;

-- ---------------------------------------------------------------- dívidas
insert into public.debts (id, user_id, creditor, original_amount, due_date) values
  ('dddd5555-0000-0000-0000-000000000001', '55555555-5555-5555-5555-555555555555', 'Fornecedor', 1000.00, current_date + 3);
insert into public.debt_payments (user_id, debt_id, amount) values ('55555555-5555-5555-5555-555555555555', 'dddd5555-0000-0000-0000-000000000001', 400.00);
do $$ begin
  assert (select status from public.debts) = 'open', 'dívida quitada cedo demais';
  begin
    insert into public.debt_payments (user_id, debt_id, amount) values ('55555555-5555-5555-5555-555555555555', 'dddd5555-0000-0000-0000-000000000001', 700.00);
    raise exception 'pagamento acima do saldo aceito';
  exception when sqlstate 'P0422' then null; end;
  insert into public.debt_payments (user_id, debt_id, amount) values ('55555555-5555-5555-5555-555555555555', 'dddd5555-0000-0000-0000-000000000001', 600.00);
  assert (select status from public.debts) = 'paid', 'dívida não foi quitada';
  begin
    insert into public.debt_payments (user_id, debt_id, amount) values ('55555555-5555-5555-5555-555555555555', 'dddd5555-0000-0000-0000-000000000001', 1.00);
    raise exception 'pagamento em dívida quitada aceito';
  exception when others then if sqlerrm = 'pagamento em dívida quitada aceito' then raise; end if; end;
  -- pagamento em dívida de outro usuário é impossível
  begin
    insert into public.debt_payments (user_id, debt_id, amount) values ('66666666-6666-6666-6666-666666666666', 'dddd5555-0000-0000-0000-000000000001', 1.00);
    raise exception 'pagamento cruzado entre usuários aceito';
  exception when others then if sqlerrm = 'pagamento cruzado entre usuários aceito' then raise; end if; end;
end $$;

-- ---------------------------------------------------------------- auditoria, fila, webhook, segredos
insert into public.muse_audit (id, user_id, action, summary, status) values
  ('aaaa5555-1111-0000-0000-000000000001', '55555555-5555-5555-5555-555555555555', 'tasks.create', 'Criou tarefa', 'applied');
insert into public.muse_outbox (user_id, event_type, correlation_id, payload) values
  ('55555555-5555-5555-5555-555555555555', 'task.due', 'task.due:abc:2026-12-22', '{}'::jsonb);
do $$ declare n int; begin
  begin
    insert into public.muse_outbox (user_id, event_type, correlation_id, payload) values ('55555555-5555-5555-5555-555555555555', 'task.due', 'task.due:abc:2026-12-22', '{}'::jsonb);
    raise exception 'evento duplicado aceito';
  exception when unique_violation then null; end;
  select count(*) into n from public.claim_muse_outbox(10);
  assert n = 1, 'fila não reivindicou o evento';
  assert (select count(*) from public.claim_muse_outbox(10)) = 0, 'evento reivindicado duas vezes';
end $$;
insert into public.integration_secrets (user_id, owner_type, owner_id, name, value_enc) values
  ('55555555-5555-5555-5555-555555555555', 'muse_key', 'aaaa5555-0000-0000-0000-000000000003', 'muse_webhook', 'v1:xx:yy');
insert into public.project_updates (user_id, project_id, note, progress)
  select '55555555-5555-5555-5555-555555555555', id, 'x', 10 from public.projects limit 0;
insert into public.muse_settings (user_id) values ('55555555-5555-5555-5555-555555555555');

-- ---------------------------------------------------------------- isolamento e privilégios (RLS)
set role authenticated;
select set_config('request.jwt.claim.sub', '66666666-6666-6666-6666-666666666666', false);
do $$ declare n int; begin
  assert (select count(*) from public.muse_audit) = 0, 'VAZAMENTO: B vê auditoria de A';
  assert (select count(*) from public.muse_confirmations) = 0, 'VAZAMENTO: B vê confirmações de A';
  assert (select count(*) from public.muse_outbox) = 0, 'VAZAMENTO: B vê fila de A';
  assert (select count(*) from public.debts) = 0, 'VAZAMENTO: B vê dívidas de A';
  assert (select count(*) from public.debt_payments) = 0, 'VAZAMENTO: B vê pagamentos de A';
  assert (select count(*) from public.muse_settings) = 0, 'VAZAMENTO: B vê configurações de A';
  assert (select count(*) from public.api_tokens where kind = 'muse') = 0, 'VAZAMENTO: B vê chaves do Muse de A';
  update public.debts set creditor = 'hack'; get diagnostics n = row_count; assert n = 0, 'B alterou dívida de A';
  update public.muse_confirmations set status = 'rejected'; get diagnostics n = row_count; assert n = 0, 'B alterou confirmação de A';
  begin perform * from public.muse_idempotency; raise exception 'B leu idempotência'; exception when insufficient_privilege then null; end;
  begin perform * from public.muse_rate_limits; raise exception 'B leu limites'; exception when insufficient_privilege then null; end;
  begin perform * from public.owner_lock; raise exception 'B leu owner_lock'; exception when insufficient_privilege then null; end;
  begin perform * from public.integration_secrets; raise exception 'B leu segredos'; exception when insufficient_privilege then null; end;
  begin insert into public.debts (creditor, original_amount, user_id) values ('x', 1, '55555555-5555-5555-5555-555555555555'); raise exception 'B criou dívida para A'; exception when insufficient_privilege then null; end;
end $$;
-- Nem o dono (autenticado) escreve em auditoria/fila/idempotência, nem executa as funções do servidor.
select set_config('request.jwt.claim.sub', '55555555-5555-5555-5555-555555555555', false);
do $$ begin
  begin insert into public.muse_audit (id, user_id, action, summary) values (gen_random_uuid(), '55555555-5555-5555-5555-555555555555', 'x', 'forjada'); raise exception 'app forjou auditoria'; exception when insufficient_privilege then null; end;
  begin insert into public.muse_outbox (user_id, event_type, correlation_id) values ('55555555-5555-5555-5555-555555555555', 'task.due', 'forjado-0001'); raise exception 'app forjou fila'; exception when insufficient_privilege then null; end;
  begin perform public.use_muse_key(repeat('1', 64)); raise exception 'app executou use_muse_key'; exception when insufficient_privilege then null; end;
  begin perform public.muse_idem_begin('55555555-5555-5555-5555-555555555555', null, 'idem-key-9999', repeat('c', 64)); raise exception 'app executou idem_begin'; exception when insufficient_privilege then null; end;
  begin perform public.muse_consume_confirmation(gen_random_uuid(), '55555555-5555-5555-5555-555555555555', 'x', repeat('c', 64)); raise exception 'app consumiu confirmação'; exception when insufficient_privilege then null; end;
  begin perform public.usage_reserve('55555555-5555-5555-5555-555555555555', 'tts_chars', 1, 100); raise exception 'app executou usage_reserve'; exception when insufficient_privilege then null; end;
  -- o dono vê e revoga as próprias chaves, mas não as reativa nem muda escopos
  assert (select count(*) from public.api_tokens where kind = 'muse') = 3, 'dono não vê as próprias chaves';
  begin update public.api_tokens set scopes = '{jarvis:write}' where kind = 'muse'; raise exception 'app alterou escopos'; exception when insufficient_privilege then null; end;
  begin update public.api_tokens set expires_at = now() + interval '10 years' where kind = 'muse'; raise exception 'app estendeu validade'; exception when insufficient_privilege then null; end;
end $$;
reset role;

-- ---------------------------------------------------------------- tetos de custo
do $$ begin
  assert public.usage_reserve('55555555-5555-5555-5555-555555555555', 'tts_chars', 600, 1000), 'reserva dentro do teto recusada';
  assert not public.usage_reserve('55555555-5555-5555-5555-555555555555', 'tts_chars', 500, 1000), 'teto de TTS ultrapassado';
  assert public.usage_reserve('55555555-5555-5555-5555-555555555555', 'tts_chars', 400, 1000), 'reserva exata do teto recusada';
  perform public.usage_reserve('55555555-5555-5555-5555-555555555555', 'tts_chars', -600, 1000);
  assert public.usage_reserve('55555555-5555-5555-5555-555555555555', 'tts_chars', 500, 1000), 'estorno não liberou o saldo';
  begin perform public.usage_reserve('55555555-5555-5555-5555-555555555555', 'requests; drop table x', 1, 1); raise exception 'campo arbitrário aceito'; exception when others then if sqlerrm = 'campo arbitrário aceito' then raise; end if; end;
end $$;

-- ---------------------------------------------------------------- cadastro fechado
do $$ begin
  assert not (select locked from public.owner_lock), 'num banco novo o cadastro deve nascer aberto';
  if not exists (select 1 from pg_roles where rolname = 'supabase_auth_admin') then create role supabase_auth_admin nologin; end if;
end $$;
grant usage on schema auth to supabase_auth_admin;
grant insert, select on auth.users to supabase_auth_admin;
grant usage on schema public to supabase_auth_admin;
grant select, insert, update on public.user_preferences to supabase_auth_admin;
-- aberto: o serviço de autenticação cria contas normalmente
set session authorization supabase_auth_admin;
insert into auth.users (id, email) values ('77777777-7777-7777-7777-777777777777', 'primeiro@exemplo.com');
reset session authorization;
-- fechado: ninguém mais cria conta
select public.set_signups_locked(true);
set session authorization supabase_auth_admin;
do $$ begin
  begin
    insert into auth.users (id, email) values ('88888888-8888-8888-8888-888888888888', 'estranho@exemplo.com');
    raise exception 'cadastro público aceito';
  exception when sqlstate 'P0403' then null; end;
end $$;
reset session authorization;
do $$ begin
  assert not exists (select 1 from auth.users where email = 'estranho@exemplo.com'), 'estranho foi cadastrado';
  assert (select locked_at from public.owner_lock) is not null, 'locked_at não registrado';
end $$;
-- o app (authenticated) e o anon não conseguem reabrir o cadastro
set role authenticated;
do $$ begin
  begin perform public.set_signups_locked(false); raise exception 'app reabriu o cadastro'; exception when insufficient_privilege then null; end;
end $$;
reset role;
select public.set_signups_locked(false);

\echo 'TESTES DA INTEGRAÇÃO COM O MUSE (BANCO) PASSARAM'
