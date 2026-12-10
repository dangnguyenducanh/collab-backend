#!/usr/bin/env bash
# E0 calibration (SPEC 13): short ladders to choose the gateway CPU quota and the latency sampling rate.
# Usage: scripts/e0.sh   (log: logs/e0.log; every run gets a LOADTEST.md entry through scripts/run-ladder.sh)
set -uo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.nvm/versions/node/v22.22.1/bin:$PATH"
cur=""
probe() { # name gateways quota ladder sample steps step_editors   (SKIP="name name" skips runs already done, e.g. after a host reboot)
  local name=$1 n=$2 quota=$3 lad=$4 smp=$5 steps=$6 se=$7
  case " ${SKIP:-} " in *" $name "*) return;; esac
  if [ "$cur" != "$n/$quota" ]; then GW_CPU_QUOTA_US=$quota scripts/up.sh "$n" rr >/dev/null 2>&1 || { echo "up failed for $name"; return; }; cur="$n/$quota"; fi
  echo "$(date +%T) start $name (load $(cut -d' ' -f1 /proc/loadavg))"
  CONFIG=calib scripts/run-ladder.sh "$name" "$lad" STEPS=$steps STEP_EDITORS=$se STEP_S=30 LATENCY_SAMPLE_EVERY=$smp 2>&1 | tail -3
}
probe e0-g1-q4000-s4-A 1 4000 A 4 5 100
probe e0-g1-q4000-s4-B 1 4000 B 4 8 100
probe e0-g4-q4000-s4-B 4 4000 B 4 8 200
probe e0-g4-q3000-s4-B 4 3000 B 4 8 200
probe e0-g4-q2500-s4-B 4 2500 B 4 8 200
echo "$(date +%T) e0 done"
