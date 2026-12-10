#!/usr/bin/env bash
# E4 (SPEC 11, 13): optimizations O1 (batching), O2 (compression), O3 (consistent hashing) at a FIXED offered load on 2 gateways.
# Load = 80 % of the 2-gateway baseline capacity (ladder A: sustained 500 editors -> 400 editors on 50 documents), one 240 s step, 3 repetitions per variant,
# order rotated between repetitions so that host-load drift does not always hit the same variant.
# Phase 1: baseline, o1-5, o1-10, o1-20, o2, o3.   Phase 2 (after scripts/opt_summary.py chose the best BATCH_MS, pass it as BEST_MS): o1o3.
# Usage: setsid nohup scripts/e4.sh > logs/e4.log 2>&1 &          Optional: PHASE=2 BEST_MS=10, EDITORS=400
# Resumable: a run whose results/runs/<id>.json exists is skipped.
set -uo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.nvm/versions/node/v22.22.1/bin:$PATH" CUDA_VISIBLE_DEVICES=""
EDITORS=${EDITORS:-400}
# name | gateway env (BATCH_MS=.. WS_COMPRESSION=..) | LB mode | extra k6 args
phase1=("baseline||rr|" "o1-5|BATCH_MS=5|rr|" "o1-10|BATCH_MS=10|rr|" "o1-20|BATCH_MS=20|rr|" "o2|WS_COMPRESSION=1|rr|WS_COMPRESSION=1" "o3||hash|")
phase2=("o1o3|BATCH_MS=${BEST_MS:-10}|hash|")
if [ "${PHASE:-1}" = 2 ]; then variants=("${phase2[@]}"); else variants=("${phase1[@]}"); fi
n=${#variants[@]}
haproxy_bytes() { curl -s 'http://127.0.0.1:18747/stats;csv' | awk -F, '$1=="fe" && $2=="FRONTEND" {print $9, $10}'; }
for rep in 1 2 3; do
  for k in $(seq 0 $((n - 1))); do
    IFS='|' read -r name genv mode kargs <<<"${variants[$(( (k + rep - 1) % n ))]}"
    id="e4-$name-r$rep"
    [ -f "results/runs/$id.json" ] && continue
    [ -e "results/raw/$id" ] && mv "results/raw/$id" "results/raw/$id.interrupted"
    if ! env $genv scripts/up.sh 2 "$mode" >/dev/null 2>&1; then echo "$(date +%T) up failed for $id"; continue; fi
    echo "$(date +%T) start $id (gateway env: ${genv:-none}, LB $mode, load $(cut -d' ' -f1 /proc/loadavg))"
    read -r b0i b0o <<<"$(haproxy_bytes)"; t0=$(date +%s)
    CONFIG="e4-$name" REP=$rep scripts/run-ladder.sh "$id" A STEPS=1 STEP_EDITORS=$EDITORS STEP_S=240 LATENCY_SAMPLE_EVERY=4 $kargs 2>&1 | tail -3
    read -r b1i b1o <<<"$(haproxy_bytes)"; t1=$(date +%s)
    # how many connections of this run negotiated permessage-deflate (O2 is only measured if the clients really offered it)
    ndef=$(for g in $(docker ps --filter name=collab-backend-gateway- --format '{{.Names}}'); do docker logs --since "$t0" "$g" 2>&1 | grep -c 'permessage-deflate'; done | awk '{s+=$1} END{print s+0}')
    [ -d "results/raw/$id" ] && echo "$ndef" > "results/raw/$id/deflate-connections.txt"
    [ -d "results/raw/$id" ] && echo "{\"bytes_in\":$((b1i - b0i)),\"bytes_out\":$((b1o - b0o)),\"seconds\":$((t1 - t0))}" > "results/raw/$id/haproxy-bytes.json"
  done
done
echo "$(date +%T) e4 done"
