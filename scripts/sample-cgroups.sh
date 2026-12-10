#!/usr/bin/env bash
# Resource sampler for one load run (SPEC 9.7). Usage: scripts/sample-cgroups.sh <outdir>
# Every 1 s: CPU (usage, throttling) and memory of every collab-backend-* container, read from the host cgroup files.
# Every 5 s: Redis PUBLISH call count and Postgres commit count (deltas give msgs/s and commits/s).
# Stops when <outdir>/.stop appears (or on SIGTERM). Only reads; never touches containers it does not own.
set -u
out=${1:?outdir}
mkdir -p "$out"
cg=/sys/fs/cgroup/system.slice
echo "ts_ms,name,usage_usec,nr_throttled,throttled_usec,mem_bytes" > "$out/cgroups.csv"
echo "ts_ms,redis_publish_calls,redis_cmds,pg_xact_commit" > "$out/counters.csv"
trap 'exit 0' TERM INT
declare -A scope
refresh() {
  scope=()
  while read -r name; do
    id=$(docker inspect --format '{{.Id}}' "$name" 2>/dev/null) && scope[$name]="$cg/docker-$id.scope"
  done < <(docker ps --filter name=collab-backend- --format '{{.Names}}')
}
refresh
i=0
while [ ! -e "$out/.stop" ]; do
  t=$(date +%s%3N)
  if [ $((i % 5)) -eq 0 ]; then
    [ $((i % 15)) -eq 0 ] && refresh
    pub=$(docker exec collab-backend-redis-1 redis-cli info commandstats 2>/dev/null | sed -n 's/^cmdstat_publish:calls=\([0-9]*\),.*/\1/p')
    cmds=$(docker exec collab-backend-redis-1 redis-cli info stats 2>/dev/null | sed -n 's/^total_commands_processed:\([0-9]*\).*/\1/p')
    pgc=$(docker exec collab-backend-postgres-1 psql -U collab -tAc "select xact_commit from pg_stat_database where datname='collab'" 2>/dev/null)
    echo "$t,${pub:-0},${cmds:-0},${pgc:-0}" >> "$out/counters.csv"
  fi
  for name in "${!scope[@]}"; do
    d=${scope[$name]}
    [ -r "$d/cpu.stat" ] || continue
    u=$(sed -n 's/^usage_usec //p' "$d/cpu.stat"); n=$(sed -n 's/^nr_throttled //p' "$d/cpu.stat"); th=$(sed -n 's/^throttled_usec //p' "$d/cpu.stat")
    m=$(cat "$d/memory.current" 2>/dev/null || echo 0)
    echo "$t,${name#collab-backend-},$u,$n,$th,$m" >> "$out/cgroups.csv"
  done
  i=$((i + 1))
  # keep a 1 s cadence: sleep to the next full second
  now=$(date +%s%3N); wait_ms=$((1000 - (now - t))); [ $wait_ms -gt 0 ] && sleep "0.$(printf '%03d' $wait_ms)"
done
