#!/usr/bin/env bash
# Usage: scripts/up.sh <N gateways> <rr|hash> [obs]
set -euo pipefail
cd "$(dirname "$0")/.."
export CUDA_VISIBLE_DEVICES=""
N=${1:-1}; MODE=${2:-rr}; PROFILE=${3:-}
[[ "$MODE" == rr || "$MODE" == hash ]] || { echo "mode must be rr or hash"; exit 2; }
scripts/make-env.sh >/dev/null
export LB_MODE=$MODE
args=(-p collab-backend)
if [ "$PROFILE" = obs ]; then args+=(--profile obs); export OTEL_ENDPOINT=http://jaeger:4318; fi
docker compose "${args[@]}" up -d --build --scale gateway="$N" --wait
# HAProxy reads the config at start; recreate it when the mode changed.
docker compose "${args[@]}" up -d --force-recreate --no-deps haproxy >/dev/null
for i in $(seq 1 30); do
  curl -fsS http://127.0.0.1:18741/healthz >/dev/null 2>&1 && { echo "up: $N gateway(s), LB mode $MODE, http://127.0.0.1:18741"; exit 0; }
  sleep 1
done
echo "load balancer did not become healthy" >&2; exit 1
