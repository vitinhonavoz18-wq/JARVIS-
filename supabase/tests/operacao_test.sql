-- Dono no servidor e segredo do cron (Vault simulado).
begin;
do $$ begin
  assert public.muse_owner_id() is null, 'sem cofre, nenhum dono';
  assert not public.check_cron_secret('qualquer'), 'sem cofre, cron recusado';
end $$;
create schema vault;
create table vault.decrypted_secrets (name text, decrypted_secret text);
insert into vault.decrypted_secrets values ('cron_secret', repeat('a', 64));
do $$ begin
  assert public.check_cron_secret(repeat('a', 64)), 'segredo certo';
  assert not public.check_cron_secret(repeat('b', 64)), 'segredo errado';
  assert not public.check_cron_secret(null) and not public.check_cron_secret(''), 'segredo vazio';
  update vault.decrypted_secrets set decrypted_secret = 'curto';
  assert not public.check_cron_secret('curto'), 'segredo fraco nunca vale';
  assert not has_function_privilege('authenticated', 'public.muse_owner_id()', 'execute');
  assert not has_function_privilege('anon', 'public.check_cron_secret(text)', 'execute');
  assert not has_function_privilege('service_role', 'public.vault_value(text)', 'execute');
  assert not has_table_privilege('authenticated', 'public.owner_lock', 'select');
end $$;
rollback;
\echo TESTES DE OPERAÇÃO DO SERVIDOR PASSARAM
