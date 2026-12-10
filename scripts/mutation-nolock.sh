#!/usr/bin/env bash
# Does the compaction stress test notice the missing advisory lock? Replace append_updates() by a version
# without the shared lock, run the 5,000-append / 4-gateway test N times, restore the schema, record how
# often the verifier found a lost acknowledged update.  Usage: scripts/mutation-nolock.sh [N=6]
# Needs the compose Postgres (scripts/up.sh or `docker compose -p collab-backend up -d postgres redis`).
set -uo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.nvm/versions/node/v22.22.1/bin:$PATH" CUDA_VISIBLE_DEVICES=""
N=${1:-6}
PW=$(sed -n 's/^PG_PASSWORD=//p' .env)
export DATABASE_URL="postgres://collab:${PW}@127.0.0.1:18742/collab"
docker exec collab-backend-postgres-1 psql -U collab -qc "CREATE OR REPLACE FUNCTION append_updates(p_docs uuid[], p_updates bytea[], p_gw text) RETURNS void LANGUAGE plpgsql AS \$\$ BEGIN INSERT INTO doc_updates (doc_id, update, gateway) SELECT d, u, p_gw FROM unnest(p_docs, p_updates) AS t(d, u); END \$\$;"
# the deterministic version first: holds an uncommitted lower seq and expects the compaction to refuse
SKIP_MIGRATE=1 taskset -c 19-21 npx vitest run tests/integration/multi-gateway.test.ts -t "deterministic lock test" > logs/mutation-nolock-det.log 2>&1 && det=passed || det=failed
lost=0; passed=0
for i in $(seq 1 "$N"); do
  if SKIP_MIGRATE=1 taskset -c 19-21 npx vitest run tests/integration/multi-gateway.test.ts -t "20\+ compactions" > "logs/mutation-nolock-$i.log" 2>&1; then passed=$((passed+1)); else lost=$((lost+1)); fi
done
npx tsx src/server/migrate.ts                     # restore the real function
mkdir -p results
printf '{"mutation":"append_updates without the shared advisory lock","runs":%s,"runs_with_lost_acked_update":%s,"runs_clean":%s,"deterministic_lock_test_under_mutation":"%s","load_avg_1m":"%s","date":"%s"}\n' \
  "$N" "$lost" "$passed" "$det" "$(cut -d' ' -f1 /proc/loadavg)" "$(date -u +%FT%TZ)" | tee results/mutation-nolock.json
