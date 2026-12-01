\o /dev/null
\set ON_ERROR_STOP on
-- Testes de segurança da versão 3.0 (empresas, decisões, cofre, roda da vida, orçamento).
insert into auth.users (id, email) values
  ('55555555-5555-5555-5555-555555555555', 'vida@exemplo.com'),
  ('66666666-6666-6666-6666-666666666666', 'intruso@exemplo.com');

-- Dados antigos continuam válidos: notas existentes recebem tipo "note" sem perder conteúdo.
do $$ begin
  assert (select count(*) from public.notes where kind is null) = 0, 'nota sem tipo';
end $$;

set role authenticated;
select set_config('request.jwt.claim.sub', '55555555-5555-5555-5555-555555555555', false);
insert into public.companies (id, name) values ('aaaaaaaa-3333-0000-0000-000000000001', 'FlyDelivery');
insert into public.projects (id, name, company_id) values ('aaaaaaaa-3333-0000-0000-000000000002', 'Afiliados', 'aaaaaaaa-3333-0000-0000-000000000001');
insert into public.notes (title, content_text, kind, company_id) values ('Comissão', 'Comissão de 25% recorrente', 'decision', 'aaaaaaaa-3333-0000-0000-000000000001');
insert into public.decisions (title, company_id, project_id) values ('Comissão de afiliados 25%', 'aaaaaaaa-3333-0000-0000-000000000001', 'aaaaaaaa-3333-0000-0000-000000000002');
insert into public.user_memories (category, content, company_id) values ('trabalho', 'Comissão 25% recorrente', 'aaaaaaaa-3333-0000-0000-000000000001');
insert into public.life_areas (key, name, current_score, desired_score) values ('financeiro', 'Financeiro', 4, 9);
insert into public.budget_lines (kind, name, amount) values ('income', 'Salário', 2000), ('investment', 'Reserva', 500);
insert into public.goals (id, title, target, area_key, baseline) values ('aaaaaaaa-3333-0000-0000-000000000003', 'Renda de 20 mil', 20000, 'financeiro', 5000);
insert into public.goals (title, parent_id, horizon) values ('Primeiro marco', 'aaaaaaaa-3333-0000-0000-000000000003', 'milestone');
insert into public.vault_keys (salt, kdf_iterations, verifier_iv, verifier_ct) values ('c2FsdHNhbHRzYWx0c2FsdA==', 600000, 'aXZpdml2aXZpdml2', 'Y2lwaGVydGV4dA==');
insert into public.vault_items (id, label, kind, iv, ciphertext) values ('aaaaaaaa-3333-0000-0000-000000000004', 'Token OpenAI', 'api_token', 'aXZpdml2aXZpdml2', 'Y2lwaGVydGV4dGNpcGhlcg==');
insert into public.vault_access_log (item_id, action) values ('aaaaaaaa-3333-0000-0000-000000000004', 'create');
insert into public.knowledge_links (source_type, source_id, target_type, target_id, status)
values ('company', 'aaaaaaaa-3333-0000-0000-000000000001', 'project', 'aaaaaaaa-3333-0000-0000-000000000002', 'confirmed');

do $$ begin
  -- Regras de consistência
  begin
    insert into public.companies (name) values ('  flydelivery ');
    raise exception 'empresa duplicada aceita';
  exception when unique_violation then null;
  end;
  begin
    insert into public.life_areas (key, name, current_score) values ('saude', 'Saúde', 11);
    raise exception 'nota acima de 10 aceita';
  exception when check_violation then null;
  end;
  begin
    insert into public.budget_lines (kind, name, amount) values ('expense', 'Negativo', -5);
    raise exception 'valor negativo aceito';
  exception when check_violation then null;
  end;
  begin
    insert into public.vault_keys (salt, kdf_iterations, verifier_iv, verifier_ct) values ('c2FsdHNhbHRzYWx0c2FsdA==', 1000, 'aXZpdml2aXZpdml2', 'Y2lwaGVydGV4dA==');
    raise exception 'derivação de chave fraca aceita';
  exception when check_violation or unique_violation then null;
  end;
  -- Histórico do cofre é somente inclusão
  begin
    delete from public.vault_access_log;
    raise exception 'histórico do cofre apagado';
  exception when insufficient_privilege then null;
  end;
  begin
    update public.vault_access_log set action = 'view';
    raise exception 'histórico do cofre alterado';
  exception when insufficient_privilege then null;
  end;
  -- Ao apagar a empresa, os itens ficam (só perdem o vínculo)
end $$;

-- Intruso: não vê, não altera, não apaga e não vincula itens de outra pessoa
select set_config('request.jwt.claim.sub', '66666666-6666-6666-6666-666666666666', false);
do $$ declare n int; begin
  select count(*) into n from public.companies; assert n = 0, 'intruso viu empresas';
  select count(*) into n from public.decisions; assert n = 0, 'intruso viu decisões';
  select count(*) into n from public.vault_items; assert n = 0, 'intruso viu o cofre';
  select count(*) into n from public.vault_keys; assert n = 0, 'intruso viu a chave do cofre';
  select count(*) into n from public.vault_access_log; assert n = 0, 'intruso viu o histórico do cofre';
  select count(*) into n from public.life_areas; assert n = 0, 'intruso viu a roda da vida';
  select count(*) into n from public.budget_lines; assert n = 0, 'intruso viu o orçamento';
  select count(*) into n from public.knowledge_links; assert n = 0, 'intruso viu o mapa neural';
  update public.vault_items set label = 'x'; get diagnostics n = row_count; assert n = 0, 'intruso alterou o cofre';
  delete from public.companies; get diagnostics n = row_count; assert n = 0, 'intruso apagou empresas';
  begin
    insert into public.notes (title, company_id) values ('x', 'aaaaaaaa-3333-0000-0000-000000000001');
    raise exception 'intruso vinculou nota a empresa alheia';
  exception when foreign_key_violation then null;
  end;
  begin
    insert into public.decisions (title, project_id) values ('x', 'aaaaaaaa-3333-0000-0000-000000000002');
    raise exception 'intruso vinculou decisão a projeto alheio';
  exception when foreign_key_violation then null;
  end;
  begin
    insert into public.goals (title, parent_id) values ('x', 'aaaaaaaa-3333-0000-0000-000000000003');
    raise exception 'intruso pendurou meta em meta alheia';
  exception when foreign_key_violation then null;
  end;
  begin
    insert into public.vault_items (user_id, label, iv, ciphertext) values ('55555555-5555-5555-5555-555555555555', 'x', 'aXZpdml2aXZpdml2', 'Y2lwaGVydGV4dA==');
    raise exception 'intruso gravou no cofre de outra pessoa';
  exception when insufficient_privilege then null;
  end;
end $$;

-- Anônimo não acessa nada
reset role;
set role anon;
do $$ begin
  begin
    perform count(*) from public.vault_items;
    raise exception 'anônimo leu o cofre';
  exception when insufficient_privilege then null;
  end;
end $$;

-- Dono apaga a empresa: projeto, nota, decisão e memória continuam, sem vínculo.
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '55555555-5555-5555-5555-555555555555', false);
delete from public.companies where id = 'aaaaaaaa-3333-0000-0000-000000000001';
do $$ begin
  assert (select count(*) from public.projects where name = 'Afiliados' and company_id is null) = 1, 'projeto perdido ao apagar empresa';
  assert (select count(*) from public.notes where title = 'Comissão' and company_id is null) = 1, 'nota perdida ao apagar empresa';
  assert (select count(*) from public.decisions where company_id is null) = 1, 'decisão perdida ao apagar empresa';
  assert (select count(*) from public.user_memories where content like 'Comissão%' and company_id is null) = 1, 'memória perdida ao apagar empresa';
end $$;
reset role;
\o
\echo 'RLS 3.0 OK'
