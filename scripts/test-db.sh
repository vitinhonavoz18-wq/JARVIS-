#!/usr/bin/env bash
# Aplica as migrations num Postgres temporário e roda os testes de RLS.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PGBIN="${PGBIN:-$(ls -d /usr/lib/postgresql/*/bin | tail -1)}"
DIR="$(mktemp -d)"
PORT="${PGPORT_TEST:-55432}"
cleanup() { "$PGBIN/pg_ctl" -D "$DIR/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$DIR"; }
trap cleanup EXIT
RUNAS=()
if [ "$(id -u)" = "0" ]; then chown -R postgres "$DIR"; RUNAS=(sudo -u postgres); fi
"${RUNAS[@]}" "$PGBIN/initdb" -D "$DIR/data" -U postgres -A trust >/dev/null
"${RUNAS[@]}" "$PGBIN/pg_ctl" -D "$DIR/data" -o "-p $PORT -k $DIR -c listen_addresses=''" -w start >/dev/null
PSQL=(psql -h "$DIR" -p "$PORT" -U postgres -d postgres -v ON_ERROR_STOP=1 -q)
"${PSQL[@]}" -f "$ROOT/supabase/tests/auth_stub.sql"
for f in "$ROOT"/supabase/migrations/*.sql; do
  case "$f" in *storage_and_realtime*) continue ;; esac  # depende do Storage/Realtime do Supabase
  "${PSQL[@]}" -f "$f"
done
echo "Migration aplicada."
"${PSQL[@]}" -f "$ROOT/supabase/tests/lembretes_test.sql"
"${PSQL[@]}" -f "$ROOT/supabase/tests/rls_test.sql"
"${PSQL[@]}" -f "$ROOT/supabase/tests/rls_v2_test.sql"
"${PSQL[@]}" -f "$ROOT/supabase/tests/memory_test.sql"
"${PSQL[@]}" -f "$ROOT/supabase/tests/muse_test.sql"
"${PSQL[@]}" -f "$ROOT/supabase/tests/operacao_test.sql"
"${PSQL[@]}" -f "$ROOT/supabase/tests/muse_jobs_test.sql"
"${PSQL[@]}" -f "$ROOT/supabase/rollback/20261228000008_down.sql"
"${PSQL[@]}" -c "do \$\$ begin assert not exists (select 1 from information_schema.columns where table_name = 'reminders' and column_name = 'minutes_before'); end \$\$;"
"${PSQL[@]}" -f "$ROOT/supabase/rollback/20261223000007_down.sql"
"${PSQL[@]}" -f "$ROOT/supabase/rollback/20261222000006_down.sql"
# A reversão da integração com o Muse e a da 2.0 removem só o que criaram e podem ser reaplicadas.
"${PSQL[@]}" -f "$ROOT/supabase/rollback/20261221000005_down.sql"
"${PSQL[@]}" -c "do \$\$ begin assert to_regclass('public.muse_audit') is null; assert to_regclass('public.debts') is null; assert to_regclass('public.api_tokens') is not null; assert to_regclass('public.automations') is not null; end \$\$;"
echo "REVERSÃO DA INTEGRAÇÃO COM O MUSE OK"
"${PSQL[@]}" -f "$ROOT/supabase/rollback/20261124000005_down.sql"
"${PSQL[@]}" -c "do \$\$ begin assert to_regclass('public.decision_history') is null; assert to_regclass('public.user_memories') is not null; end \$\$;"
echo "REVERSÃO DO MEMORY ENGINE OK"
"${PSQL[@]}" -f "$ROOT/supabase/rollback/20261120000004_down.sql"
"${PSQL[@]}" -c "do \$\$ begin assert to_regclass('public.automations') is null; assert to_regclass('public.tasks') is not null; end \$\$;"
"${PSQL[@]}" -f "$ROOT/supabase/migrations/20261120000004_intelligence_core.sql"
"${PSQL[@]}" -f "$ROOT/supabase/migrations/20261124000005_memory_engine.sql"
"${PSQL[@]}" -f "$ROOT/supabase/migrations/20261221000005_muse_integration.sql"
"${PSQL[@]}" -f "$ROOT/supabase/migrations/20261222000006_operacao_servidor.sql"
"${PSQL[@]}" -f "$ROOT/supabase/migrations/20261223000007_muse_jobs.sql"
"${PSQL[@]}" -f "$ROOT/supabase/migrations/20261228000008_lembretes_recorrentes.sql"
# Com contas já existentes (como em produção) a migration nasce com o cadastro FECHADO.
"${PSQL[@]}" -c "do \$\$ begin assert (select locked from public.owner_lock), 'cadastro deveria nascer fechado com usuários existentes'; end \$\$;"
echo "REVERSÃO E REAPLICAÇÃO DA 2.0 E DA INTEGRAÇÃO COM O MUSE OK"
