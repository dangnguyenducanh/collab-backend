#!/usr/bin/env bash
# E5 headline capacity: the final configuration (LB_MODE=hash, BATCH_MS=0, no compression, 0.4 vCPU gateways, COMPACT_EVERY=500)
# on ladders A and B for 1, 2 and 4 gateways x 3 repetitions (SPEC 13). Rows go to results/capacity.csv with config=final.
# Ladder A first (all nine runs), then ladder B; inside a ladder the order is interleaved across repetitions (1 2 4, then 4 2 1, then 1 2 4)
# so that host-load drift hits every node count alike. Resumable: a run with results/runs/<id>.json is skipped.
# Usage: setsid nohup scripts/e5.sh > logs/e5.log 2>&1 &      Optional: LADDERS="A" to run one ladder only.
set -uo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.nvm/versions/node/v22.22.1/bin:$PATH" CUDA_VISIBLE_DEVICES=""
# gateways+ladder -> steps step_editors latency_sample: the same ladders as the baseline (scripts/e1e2.sh), so the two are comparable
plan() {
  case "$1" in
    1A) echo "8 50 2";;   1B) echo "7 100 2";;
    2A) echo "8 100 4";;  2B) echo "8 200 4";;
    4A) echo "8 100 4";;  4B) echo "8 200 4";;
  esac
}
cur=""
for lad in ${LADDERS:-A B}; do
  for rep in 1 2 3; do
    if [ $((rep % 2)) = 1 ]; then order="1 2 4"; else order="4 2 1"; fi
    for n in $order; do
      read -r steps se smp <<<"$(plan "$n$lad")"
      id="e5$(echo "$lad" | tr 'AB' 'ab')-g$n-$lad-r$rep"
      [ -f "results/runs/$id.json" ] && continue
      [ -e "results/raw/$id" ] && { echo "$(date +%T) $id: leftover raw dir from an interrupted run, moving it to results/raw/$id.interrupted"; mv "results/raw/$id" "results/raw/$id.interrupted"; }
      if [ "$cur" != "$n" ]; then scripts/up.sh "$n" hash > "logs/up-$id.log" 2>&1 || { echo "up failed for $id (see logs/up-$id.log)"; continue; }; cur=$n; fi
      echo "$(date +%T) start $id (load $(cut -d' ' -f1 /proc/loadavg))"
      CONFIG=final REP=$rep scripts/run-ladder.sh "$id" "$lad" STEPS=$steps STEP_EDITORS=$se LATENCY_SAMPLE_EVERY=$smp 2>&1 | tail -3
    done
  done
done
echo "$(date +%T) e5 done"
