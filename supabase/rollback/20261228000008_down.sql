-- Reverte 20261228000008_lembretes_recorrentes.sql (os avisos voltam a tocar só na primeira ocorrência).
alter table public.reminders drop column if exists minutes_before;
