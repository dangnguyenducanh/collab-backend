#!/usr/bin/env bash
# B5: every gateway container carries the cpuset, CFS quota and memory limit from SPEC D9, and both HAProxy configs validate.
set -euo pipefail
cd "$(dirname "$0")/.."
out=results/compose-limits.json
ids=$(docker ps -q --filter "label=com.docker.compose.project=collab-backend" --filter "label=com.docker.compose.service=gateway")
[ -n "$ids" ] || { echo "no gateway containers" >&2; exit 1; }
{
  echo '{"gateways":['
  first=1
  for id in $ids; do
    [ $first = 1 ] || echo ','
    first=0
    docker inspect "$id" --format '{"name":"{{.Name}}","cpuset":"{{.HostConfig.CpusetCpus}}","cpu_period":{{.HostConfig.CpuPeriod}},"cpu_quota":{{.HostConfig.CpuQuota}},"memory":{{.HostConfig.Memory}},"memory_swap":{{.HostConfig.MemorySwap}}}'
  done
  echo '],"haproxy_check":'
  if docker run --rm --cpuset-cpus 20,21 --memory 128m -v "$PWD/deploy/haproxy:/cfg:ro" haproxy:3.0-alpine sh -c 'haproxy -c -q -f /cfg/rr.cfg && haproxy -c -q -f /cfg/hash.cfg'; then echo '"rr and hash configs valid"'; else echo '"INVALID"'; fi
  echo '}'
} > "$out"
cat "$out"
