-- =====================================================================
-- Avisos em todas as ocorrências de um compromisso recorrente (antes, só a primeira avisava).
-- ADITIVA: coluna opcional, sem alterar linhas existentes. Reversão: supabase/rollback/20261228000008_down.sql
-- A antecedência fica guardada porque remind_at muda com o horário de silêncio e com novas tentativas.
-- =====================================================================
alter table public.reminders
  add column if not exists minutes_before int check (minutes_before between 0 and 20160);

comment on column public.reminders.minutes_before is
  'Antecedência em minutos. Preenchida só em compromissos recorrentes; process-reminders usa para agendar o próximo aviso.';
