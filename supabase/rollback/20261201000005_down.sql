-- Reverte a migration 20261201000005 (remove SOMENTE o que ela criou). Faça backup antes:
-- as linhas das tabelas novas (empresas, decisões, cofre, orçamento, roda da vida) serão perdidas.
drop table if exists public.vault_access_log, public.vault_items, public.vault_keys, public.budget_lines,
  public.life_areas, public.knowledge_links, public.decisions;
alter table if exists public.goals drop constraint if exists goals_parent_fk, drop constraint if exists goals_company_fk,
  drop constraint if exists goals_not_own_parent, drop constraint if exists goals_id_user_uq;
alter table if exists public.goals drop column if exists area_key, drop column if exists baseline, drop column if exists company_id,
  drop column if exists parent_id, drop column if exists horizon;
alter table if exists public.user_memories drop constraint if exists user_memories_company_fk;
alter table if exists public.user_memories drop column if exists company_id, drop column if exists context, drop column if exists superseded_at;
alter table if exists public.notes drop constraint if exists notes_company_fk;
alter table if exists public.notes drop column if exists kind, drop column if exists company_id, drop column if exists summary,
  drop column if exists url, drop column if exists has_secret;
alter table if exists public.projects drop constraint if exists projects_company_fk;
alter table if exists public.projects drop column if exists company_id;
drop table if exists public.companies;
