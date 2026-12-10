#!/usr/bin/env bash
# E5 supplement: ladder A with ONE gateway ended at 400 editors without a knee in all three E5 runs (the 8-step ladder was too short),
# so the 1-gateway sustained value of E5 is only a lower bound. Re-run it with 12 steps of 50 editors (600 editors, 9 minutes) so that the knee can show.
# Same configuration as scripts/e5.sh (final: hash routing); ids e5x-g1-A-r<rep>. Resumable.
# Usage: setsid nohup scripts/e5-extend.sh > logs/e5-extend.log 2>&1 &
set -uo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.nvm/versions/node/v22.22.1/bin:$PATH" CUDA_VISIBLE_DEVICES=""
scripts/up.sh 1 hash >/dev/null 2>&1 || { echo "up failed"; exit 1; }
for rep in 1 2 3; do
  id="e5x-g1-A-r$rep"
  [ -f "results/runs/$id.json" ] && continue
  [ -e "results/raw/$id" ] && mv "results/raw/$id" "results/raw/$id.interrupted"
  echo "$(date +%T) start $id (load $(cut -d' ' -f1 /proc/loadavg))"
  CONFIG=final REP=$rep scripts/run-ladder.sh "$id" A STEPS=12 STEP_EDITORS=50 LATENCY_SAMPLE_EVERY=2 2>&1 | tail -3
done
echo "$(date +%T) e5-extend done"
