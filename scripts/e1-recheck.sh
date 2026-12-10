#!/usr/bin/env bash
# E1 re-check after the room-open fix (IT10): ladder A with 2 and 4 gateways, 3 repetitions, same ladders as scripts/e1e2.sh, config label "baseline-fixed".
# With MODE=hash PREFIX=e1h CONFIG=hash-routing the same ladders run behind consistent hashing (O3): does the 2 -> 4 gateway step scale?
# The first baseline (E1/E2) was measured with a gateway whose newly opened rooms could miss updates; this says how much that mattered.
# Resumable (a run with results/runs/<id>.json is skipped). Usage: setsid nohup scripts/e1-recheck.sh > logs/e1-recheck.log 2>&1 &
set -uo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.nvm/versions/node/v22.22.1/bin:$PATH" CUDA_VISIBLE_DEVICES=""
MODE=${MODE:-rr}; PREFIX=${PREFIX:-e1f}; CONFIG=${CONFIG:-baseline-fixed}
cur=""
for rep in 1 2 3; do
  if [ $((rep % 2)) = 1 ]; then order="2 4"; else order="4 2"; fi
  for n in $order; do
    id="$PREFIX-g$n-A-r$rep"
    [ -f "results/runs/$id.json" ] && continue
    [ -e "results/raw/$id" ] && mv "results/raw/$id" "results/raw/$id.interrupted"
    if [ "$cur" != "$n" ]; then scripts/up.sh "$n" "$MODE" >/dev/null 2>&1 || { echo "up failed for $id"; continue; }; cur=$n; fi
    echo "$(date +%T) start $id (load $(cut -d' ' -f1 /proc/loadavg))"
    CONFIG=$CONFIG REP=$rep scripts/run-ladder.sh "$id" A STEPS=8 STEP_EDITORS=100 LATENCY_SAMPLE_EVERY=4 2>&1 | tail -3
  done
done
echo "$(date +%T) e1-recheck done"
