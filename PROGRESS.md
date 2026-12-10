# PROGRESS

Status: spec written (2026-12-10). Next: build step 1 (see SPEC.md section 19).

## Steps
- [x] Spec: SPEC.md, LICENSE, .gitignore, package.json + package-lock.json, deploy/haproxy configs (validated with `haproxy -c`)
- [ ] Step 1: core system and horizontal scaling (M1 + M2)
- [ ] Step 2: observability, k6 harness, baseline capacity (M3 + M4)
- [ ] Step 3: failure tests and optimizations (M5 + M6)
- [ ] Step 4: headline runs, README, teardown (M7)

## Decisions
The full table with reasons is SPEC.md section 2 (D1 to D23). The ones that shape everything:
- TypeScript on Node 22 for gateway, client and tools (Yjs is JavaScript); `ws` + y-protocols written by me, no y-websocket.
- Own ACK protocol on top of y-protocols: ACK means "committed in Postgres"; clients keep and resend unacknowledged updates; every EDIT is persisted even if memory already has it (no dedup), so no acknowledged edit can depend on another gateway's memory.
- HAProxy instead of nginx (active health checks, runtime DNS for `--scale`, `balance uri` + `hash-type consistent`); no kind (no Kubernetes on this host).
- Gateway node = container capped at 0.4 vCPU (10 ms CFS period) in cpuset 19,20 so that 1, 2, 4 nodes mean something on 3 cores; k6 alone on core 21; infrastructure on 20,21. The cap is a calibration knob.
- k6 uses a hand-written minimal Yjs update encoder (byte-identical to Yjs 13.6.33, verified on this host); real Yjs clients are used for correctness and failure tests.
- Load-balancer health check is liveness only, so a Postgres partition does not evict clients.
- Observability kept light: Prometheus, Grafana (provisioned JSON), manual OpenTelemetry spans only for edits that carry a traceparent, Jaeger all-in-one under profile `obs` (file exporter fallback).
- Dependency pins: OpenTelemetry api 1.9.1 / sdk 2.12.0 / exporter 0.300.0 (the newest exporter needs api >= 1.10, which conflicts with resources 2.x); TypeScript 5.9.3 and vitest 3.2.7 chosen for stability over the newest majors; `npm audit` reports two dev-only vitest transitive findings, `npm audit --omit=dev` is clean (accepted).
- Host ports (loopback only): 18741 HAProxy, 18742 Postgres, 18743 Redis, 18744 Prometheus, 18745 Grafana, 18746 Jaeger UI, 18747 HAProxy stats.
- If Postgres fsync on the full root disk is too slow (> 50 ms group-commit p99) the fallback is tmpfs with the durability scope stated in the README.

## Spec-time checks (2026-12-10)
- Reachable from this host: Docker Hub tags grafana/k6 1.4.0, haproxy 3.0-alpine, redis 7.4-alpine, postgres 17-alpine, node 22-slim, prom/prometheus v3.5.0, grafana/grafana 12.1.0, jaegertracing/all-in-one 1.76.0; npm packages installed (`npm install` ok, lockfile committed); haproxy:3.0-alpine pulled (31 MB).
- Docker accepts `cpuset`, `cpu_period`, `cpu_quota` (cgroup v2 shows `cpu.max 4000 10000`); cgroup stat files are readable by the build user.
- Prototype: hand-made Yjs updates equal Yjs output byte for byte; y-protocols/lib0/ioredis APIs present; Chrome headless shell 159 is cached at ~/.cache/ms-playwright; matplotlib 3.11 in swecy.
- Host at spec time: load average about 30 on 24 cores, 24 GB RAM available, root disk 97 % full.
