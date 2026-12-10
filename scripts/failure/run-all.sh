#!/usr/bin/env bash
# E3: every failure scenario of SPEC section 10, 5 repetitions each (resumable: run.ts continues after the repetitions already in results/failure/<scenario>-g<N>.json).
# Usage: setsid nohup scripts/failure/run-all.sh > logs/failure.log 2>&1 &      Optional: REPS=5, UP_ENV="BATCH_MS=10" (gateway flags for the final-configuration re-run), TAG= (suffix is not used: results are named by scenario and N).
set -uo pipefail
cd "$(dirname "$0")/../.."
export PATH="$HOME/.nvm/versions/node/v22.22.1/bin:$PATH" CUDA_VISIBLE_DEVICES=""
REPS=${REPS:-5}
# scenario gateways LB mode
plan="pg-partition 2 rr
redis-restart 2 rr
gateway-kill 2 rr
gateway-kill 4 rr
gateway-kill-hash 2 hash
gateway-kill-hash 4 hash"
cur=""
while read -r sc n mode; do
  [ -n "${ONLY:-}" ] && [ "$ONLY" != "$sc-g$n" ] && continue
  if [ "$cur" != "$n-$mode" ]; then env ${UP_ENV:-} scripts/up.sh "$n" "$mode" >/dev/null 2>&1 || { echo "up failed for $n $mode"; continue; }; cur="$n-$mode"; fi
  echo "$(date +%T) $sc g$n ($mode), load $(cut -d' ' -f1 /proc/loadavg)"
  taskset -c 19-21 npx tsx scripts/failure/run.ts "$sc" --gateways "$n" --reps "$REPS" 2>&1 | tail -8
done <<<"$plan"
echo "$(date +%T) failure tests done"
