#!/usr/bin/env bash
# E1 (ladder A) and E2 (ladder B) baseline capacity: 1, 2, 4 gateways x 3 repetitions (SPEC 13).
# Order is interleaved across repetitions (up, down, up through the node counts) so host-load drift hits every factor alike.
# Resumable: a run whose results/runs/<id>.json exists is skipped (after a reboot just start it again).
# Usage: setsid nohup scripts/e1e2.sh > logs/e1e2.log 2>&1 &      Optional: ONLY="g1" to restrict the node count.
set -uo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.nvm/versions/node/v22.22.1/bin:$PATH"
# gateways ladder steps step_editors latency_sample   (chosen from the E0 calibration, LOADTEST.md "E0 conclusion")
plan() {
  case "$1" in
    1A) echo "A 8 50 2";;   1B) echo "B 7 100 2";;
    2A) echo "A 8 100 4";;  2B) echo "B 8 200 4";;
    4A) echo "A 8 100 4";;  4B) echo "B 8 200 4";;
  esac
}
cur=""
for rep in 1 2 3; do
  if [ $((rep % 2)) = 1 ]; then order="1 2 4"; else order="4 2 1"; fi
  for n in $order; do
    case " ${ONLY:-1 2 4} " in *" $n "*) ;; *) continue;; esac
    for lad in A B; do
      read -r l steps se smp <<<"$(plan "$n$lad")"
      id="e$([ $lad = A ] && echo 1 || echo 2)-g$n-$lad-r$rep"
      [ -f "results/runs/$id.json" ] && continue
      [ -e "results/raw/$id" ] && { echo "$(date +%T) $id: leftover raw dir from an interrupted run, moving it to results/raw/$id.interrupted"; mv "results/raw/$id" "results/raw/$id.interrupted"; }
      if [ "$cur" != "$n" ]; then scripts/up.sh "$n" rr >/dev/null 2>&1 || { echo "up failed for $id"; continue; }; cur=$n; fi
      echo "$(date +%T) start $id (load $(cut -d' ' -f1 /proc/loadavg))"
      REP=$rep scripts/run-ladder.sh "$id" "$l" STEPS=$steps STEP_EDITORS=$se LATENCY_SAMPLE_EVERY=$smp 2>&1 | tail -3
    done
  done
done
echo "$(date +%T) e1e2 done"
