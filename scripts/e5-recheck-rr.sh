#!/usr/bin/env bash
# E5 control: the same-day round-robin baseline for 1 gateway, ladder B (3 runs, config baseline-recheck, ids e5r-g1-B-r<rep>).
# With one gateway round robin and hash routing are the same thing for the gateway, so if the E5 1-gateway ladder B value (final) differs from the
# E2 value (baseline, measured hours earlier, load 34-37) this says how much of the difference is the host and how much is the code. Resumable.
# Usage: setsid nohup scripts/e5-recheck-rr.sh > logs/e5-recheck-rr.log 2>&1 &
set -uo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.nvm/versions/node/v22.22.1/bin:$PATH" CUDA_VISIBLE_DEVICES=""
scripts/up.sh 1 rr >/dev/null 2>&1 || { echo "up failed"; exit 1; }
for rep in 1 2 3; do
  id="e5r-g1-B-r$rep"
  [ -f "results/runs/$id.json" ] && continue
  [ -e "results/raw/$id" ] && mv "results/raw/$id" "results/raw/$id.interrupted"
  echo "$(date +%T) start $id (load $(cut -d' ' -f1 /proc/loadavg))"
  CONFIG=baseline-recheck REP=$rep scripts/run-ladder.sh "$id" B STEPS=7 STEP_EDITORS=100 LATENCY_SAMPLE_EVERY=2 2>&1 | tail -3
done
echo "$(date +%T) e5-recheck-rr done"
