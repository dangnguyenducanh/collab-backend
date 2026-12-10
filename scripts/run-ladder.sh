#!/usr/bin/env bash
# One k6 ladder run against the running stack, with samplers, audit and summary (SPEC 9).
# Usage: scripts/run-ladder.sh <run-id> <A|B> [VAR=VALUE ...]
#   VAR: STEPS STEP_EDITORS STEP_S RAMP_S DOCS EDITORS_PER_DOC EDITORS_PER_VU LATENCY_SAMPLE_EVERY EDIT_HZ AWARENESS (k6 script, see loadtest/README.md)
# Environment: REP (repetition number, default 1), CONFIG (label, default baseline), NO_RESET=1 (keep database and gateways as they are).
# The stack must be up (scripts/up.sh N rr|hash); the number of gateways is read from docker.
set -euo pipefail
cd "$(dirname "$0")/.."
export CUDA_VISIBLE_DEVICES="" PATH="$HOME/.nvm/versions/node/v22.22.1/bin:$PATH"
RUN=${1:?run id}; LADDER=${2:?ladder A or B}; shift 2
REP=${REP:-1}; CONFIG=${CONFIG:-baseline}
raw=results/raw/$RUN
[ -e "$raw" ] && { echo "run $RUN exists: $raw" >&2; exit 2; }
mkdir -p "$raw"
P="docker compose -p collab-backend"
set -a; . ./.env; set +a
DBURL="postgres://collab:${PG_PASSWORD}@127.0.0.1:18742/collab"

gws=$(docker ps --filter name=collab-backend-gateway- --format '{{.Names}}' | sort)
N=$(echo "$gws" | wc -l)
up_count() { curl -s 'http://127.0.0.1:18747/stats;csv' | awk -F, '$1=="gw" && $2 ~ /^gw[0-9]/ && $18 ~ /^UP/ {n++} END{print n+0}'; }

# ---- clean start: empty tables and freshly started gateways, so runs do not depend on each other ----
if [ "${NO_RESET:-0}" != 1 ]; then
  docker exec collab-backend-postgres-1 psql -q -U collab -c "TRUNCATE doc_updates, doc_snapshots, doc_members, docs" >/dev/null
  $P restart gateway >/dev/null 2>&1
  for i in $(seq 1 60); do [ "$(up_count)" -ge "$N" ] && break; sleep 1; done
  [ "$(up_count)" -ge "$N" ] || { echo "load balancer sees $(up_count)/$N gateways" >&2; exit 1; }
  sleep 3 # Prometheus needs a scrape or two of the fresh processes
fi

first=$(echo "$gws" | head -1)
inspect() { docker inspect -f "$1" "$first"; }
quota=$(inspect '{{.HostConfig.CpuQuota}}'); period=$(inspect '{{.HostConfig.CpuPeriod}}')
flags=$(inspect '{{range .Config.Env}}{{println .}}{{end}}' | { grep -E '^(BATCH_MS|WS_COMPRESSION|COMPACT_EVERY|PG_POOL_MAX)=.' || true; } | tr '\n' ' ')
lbmode=$(docker inspect -f '{{range .Mounts}}{{.Source}}{{"\n"}}{{end}}' collab-backend-haproxy-1 | sed -n 's#.*/haproxy/\(.*\)\.cfg#\1#p')
load_start=$(cut -d' ' -f1 /proc/loadavg)
cat > "$raw/run.json" <<EOT
{"run":"$RUN","ladder":"$LADDER","rep":$REP,"config_name":"$CONFIG","gateways":$N,"lb_mode":"$lbmode",
 "gateway_quota_us":$quota,"gateway_period_us":$period,"gateway_mem":"$(inspect '{{.HostConfig.Memory}}' | awk '{printf "%d MiB", $1/1048576}')","gateway_cpuset":"$(inspect '{{.HostConfig.CpusetCpus}}')",
 "k6_cpuset":"21","k6_version":"1.4.0","gateway_flags":"${flags:-none (baseline)}","git_sha":"$(git rev-parse --short HEAD)","date":"$(date -u +%FT%TZ)","load_start":$load_start,
 "args":"$*"}
EOT

scripts/sample-cgroups.sh "$raw" > "$raw/sampler.log" 2>&1 &
sampler=$!
trap 'touch "$raw/.stop"; kill $sampler 2>/dev/null || true' EXIT

# ---- k6 -----------------------------------------------------------------------------------------------------
envs=(-e RUN="$RUN" -e LADDER="$LADDER")
for kv in "$@"; do envs+=(-e "$kv"); done
steps=8; step_s=45; for kv in "$@"; do case $kv in STEPS=*) steps=${kv#*=};; STEP_S=*) step_s=${kv#*=};; esac; done
set +e
timeout $((steps * step_s + 300)) $P --profile load run --rm --no-deps --name "collab-backend-k6-$RUN" --user "$(id -u):$(id -g)" "${envs[@]}" k6 run --quiet --no-color \
  --log-output="file=/results/raw/$RUN/acked.log" /loadtest/k6/editors.js > "$raw/k6.log" 2>&1
k6rc=$?
set -e
docker rm -f "collab-backend-k6-$RUN" >/dev/null 2>&1 || true
touch "$raw/.stop"; wait $sampler 2>/dev/null || true; trap - EXIT
load_end=$(cut -d' ' -f1 /proc/loadavg)
sed -i "s/\"load_start\":\([0-9.]*\),/\"load_start\":\1,\"load_end\":$load_end,/" "$raw/run.json"
[ $k6rc -eq 0 ] || { echo "k6 exited with $k6rc (see $raw/k6.log)" >&2; tail -5 "$raw/k6.log" >&2; exit 1; }

# ---- audit and summary ----------------------------------------------------------------------------------------
set +e
DATABASE_URL="$DBURL" npx tsx scripts/verify.ts --acks "$raw/acked.log" --out "$raw/verify.json" > "$raw/verify.log" 2>&1
set -e
npx tsx scripts/summarize-run.ts "$RUN"
