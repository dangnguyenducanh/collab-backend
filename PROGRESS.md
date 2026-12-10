# PROGRESS

Status: step 2 of 4 done (2026-12-10): observability, k6 harness, baseline capacity (M3 + M4). Next: step 3 (failure tests and optimizations).

## Steps
- [x] Spec: SPEC.md, LICENSE, .gitignore, package.json + package-lock.json, deploy/haproxy configs (validated with `haproxy -c`)
- [x] Step 1: core system and horizontal scaling (M1 + M2)
- [x] Step 2: observability, k6 harness, baseline capacity (M3 + M4)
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

## Step 1 report (2026-12-10)

### What was built
- `src/protocol.ts`, `src/client/provider.ts` (class `CollabProvider`), gateway (`src/server/{gateway,room,conn,store,bus,auth,http,config,log,metrics,main,migrate}.ts`), `db/schema.sql`, web editor (`src/web/`, bundled by `scripts/build-web.mjs` into `web/dist`), `scripts/verify.ts`, `loadtest/k6/yjs-lite.js` (needed early because A8 pins it), `Dockerfile`, `compose.yaml` (postgres, redis, haproxy, gateway; Prometheus/Grafana/Jaeger/k6 come in step 2), `scripts/{up,down,make-env}.sh`, `DESIGN.md`.
- Tests: 38 (unit 17 + integration 21), all green, `taskset -c 19-21 npm test` takes about 25 s at load average 30-45.
  - Unit: protocol round trips; yjs-lite byte-identical to Yjs for 1,000 random cases + decoder cases; `Y.mergeUpdates` order/grouping/hole independence (25 random histories); Persister (one batch in flight, retry of the same prefix, backpressure); verifier with negative controls and delete-set check.
  - Integration (real Postgres + Redis from compose): IT0 `bytea[]` round trip; IT1 convergence (5 clients, 2,000 seeded random inserts/deletes); IT2 persistence incl. gateway crash with acknowledged edits; IT3 auth/access/4401/limits (also IT3b: 1003, 4429, 1009, 4400 and that a garbage EDIT is not persisted); IT4 presence; IT5 ack-after-commit with an exclusive advisory lock + reconnect resend; IT6 three gateways (edits < 1 s, awareness, 2,000 concurrent edits, late room); IT7 compaction (1,200 appends; 20+ compactions during 5,000 appends from 4 gateways with verifier 0 missing; deterministic lock test; verifier negative control); IT8 `docker restart` of Redis during editing on two gateways (converged about 3.4 s after the restart began, 0 missing); A7 headless-Chrome smoke (two pages, typing, presence).
- Compose checks: `scripts/check-lb.ts rr` (20 of 20 attempts landed on different gateways), `scripts/check-lb.ts hash` with 4 gateways (every document on exactly one gateway; documents spread over 4 of 4 gateways), `scripts/check-limits.sh` (`results/compose-limits.json`: cpuset `19,20`, quota 4000/10000, 512 MiB, both HAProxy configs valid), `scripts/smoke.ts` (two clients on different gateways through HAProxy, text equal in Postgres), `/` and `/main.js` served through the LB, SIGTERM of a gateway exits 0.

### Measured numbers
- Postgres commit latency on this host (named volume, `fsync on`): p50 4.55 ms, p95 9.41 ms, p99 16.72 ms, max 21.8 ms over 400 commits at load average 36.9 (`results/pg-commit-latency.json`). Under the 50 ms threshold, so no tmpfs fallback.
- Idle compose stack (4 gateways): about 25-35 MiB per gateway.
- Lock mutation (`scripts/mutation-nolock.sh`, `results/mutation-nolock.json`): with the shared advisory lock removed from `append_updates`, the probabilistic stress test (5,000 appends, 4 gateways) found a lost acknowledged update in 2 of 8 runs (earlier manual runs: 1 of 3, and 1 of 8 in the first scripted attempt), the deterministic lock test failed every time. So the stress test is a weak detector of that race, and the deterministic test is the real guard. With the lock, every run was clean.
- Compaction time seen in the 4-gateway stress test: 20-130 ms per compaction when not contended; up to about 600 ms when four gateways compact the same hot document at once (they wait for each other's exclusive lock). Step 2 should measure what that does to p99.

### Decisions (added in step 1; the D1-D23 table in SPEC.md still applies)
- Provider class is `CollabProvider`; client sends its step1 and pending EDIT right after HELLO and answers the server's step1 with step2 (a viewer never sends step2).
- Snapshot + log tail are read in one SQL statement (one MVCC snapshot), otherwise a compaction between two reads silently drops rows from a loading room.
- Empty step2 (2 bytes) is not persisted; non-empty step2/update frames are persisted but never acked.
- Redis loss handling beyond SPEC 5.4, found by IT8 failing about one run in four: (1) second catch-up `CATCHUP_RECHECK_MS` (2 s) after a subscriber reconnect, covering updates published into the gap and committed only after the first read; (2) a room whose publish failed sends a RESYNC envelope once the publisher is back and its own queue is flushed; (3) a new room asks peers for awareness (PRESENCE_REQ), because presence is stored nowhere. After this IT8 passed 6 of 6 and later runs. Residual risk (a commit slower than 2 s after a lost publish) is in DESIGN.md section 15.
- Compaction is triggered by COMMITTED rows (counter in the durable callback) and re-checked when a compaction finishes; a request for a document with a compaction already waiting is refused and re-asked. Counting enqueued rows left up to 687 rows uncompacted in the 1,200-append test.
- `ws` `maxPayload` equals the 1 MiB update limit, so an oversized frame closes with 1009 before my size check; the 4400 size check is a second line of defence.
- Rate limit test uses 1,000 one-byte frames; the stress tests raise the limit through config (`rateLimitPerSec`), the production default stays 200/s, burst 400.
- Dockerfile: `index.html` is written with `writeFile` (not `copyFile`) because the repo file mode 0660 made it unreadable for the non-root `node` user; `chmod -R a+rX /app` as a second guard. `db/schema.sql` and the HAProxy configs are mode 0644 so the Postgres/HAProxy containers can read the bind mounts.
- Tests read the DB password from the gitignored `.env` (`scripts/make-env.sh`), or `TEST_DATABASE_URL`; `SKIP_MIGRATE=1` skips the schema step (used only by the mutation script).
- Containers stay up while developing; at the end of this step everything is stopped with `docker compose -p collab-backend down -v` (images kept as cache; `scripts/down.sh` removes them at the very end in step 4).

### Problems and notes
- The host load average was 30-46 during all of step 1; timings above are for correctness, not capacity.
- IT8 depends on the Docker CLI and on the running container `collab-backend-redis-1`; it skips with a visible warning otherwise. The browser smoke skips with a warning when Chrome is missing.
- `npm audit` findings are unchanged from spec time (two dev-only vitest transitive packages).

## Step 2 report (2026-12-10)

### What was built
- Observability (M3): `src/server/{metrics,tracing}.ts`, Prometheus (DNS service discovery, 2 s scrape), Grafana dashboard `deploy/grafana/dashboards/collab.json` (generated by `scripts/gen-dashboard.py`), Jaeger under profile `obs`, `scripts/trace-one-edit.ts` (7 spans across two gateways, `results/trace-edit.{json,png,txt}`), `scripts/check-obs.ts` (`results/obs-check.json`: 14 of 14 panels with data, targets up), `results/grafana-dashboard.png`. Tests C1 (all metric names, moving counters), C2 (trace across two gateways), C3 (JSON logs with the documented fields, JWT never logged) in `tests/integration/observability.test.ts`.
- k6 harness (M4): `loadtest/k6/editors.js`, `scripts/{run-ladder.sh,sample-cgroups.sh,summarize-run.ts,e0.sh,e1e2.sh,capacity_summary.py,plot_capacity.py}`, `loadtest/README.md`; every run appends to `results/capacity.csv`, `results/runs/<run>.json` and LOADTEST.md; the acknowledged-edit audit runs after every ladder.
- Commands: `scripts/e0.sh` (calibration), `scripts/e1e2.sh` (18 baseline runs, about 2 h; resumable), `PYTHONNOUSERSITE=1 ~/miniconda3/envs/swecy/bin/python scripts/capacity_summary.py && ... scripts/plot_capacity.py` (table and `results/capacity_p99.png` from the csv).

### Results (all in LOADTEST.md, "E1 and E2 summary"; one shared 3-core host, k6 on the same host, load average 26-73)
- Sustained editors at p99 <= 200 ms, median [min-max] of 3 runs: ladder A 350 [350-400] / 500 / 500 for 1 / 2 / 4 gateways; ladder B 400 / 600 / 600 [600-800]. About 1.5x for 1 to 2 gateways, 1.0x for 2 to 4 (below the 1.3x per doubling at which SPEC section 12 allows the word "scaled").
- At the 4-gateway knee the gateways were at 69-76 % of their quota, k6 at 60-72 % of its core, all project containers at 2.2-2.45 cores: the ceiling is the shared cores, not a gateway's cap (not isolated by an experiment).
- 1 gateway, ladder B, 500 editors: server-side sync p99 7 ms, end-to-end p99 202 ms.
- Audit: 0 missing in all 25 runs (smoke, 6 calibration, 18 baseline), past the knee too.
- E0 conclusion: quota stays 0.4 vCPU (0.3 and 0.25 gave 400 sustained at 4 nodes against 800 at 0.4), `LATENCY_SAMPLE_EVERY` 4 for big ladders.

### Decisions (step 2)
- Per-run validity: audit or decoder failure invalidates a run; socket trouble (errors, early closes, editors that never connected) invalidates it only when it hit a step before the knee, because past the knee HAProxy may evict an overloaded gateway (seen in `e1-g2-A-r1`), which the step table already shows.
- 1-gateway ladders sample 1/2 of the updates and use steps of 50 (A) and 100 (B) editors; 2 and 4 gateways sample 1/4 with steps of 100 (A) and 200 (B), so that the knee lies between steps 4 and 10 and each step has at least 5,000 samples.
- HAProxy: `timeout check 4s`, `fall 3` (a saturated gateway used to be evicted with all its sockets).
- A run with a start load average above twice the median of its set would be repeated; none was (the highest, 73 in `e2-g4-B-r3`, is below 2x 38).

### Problems and notes
- The host rebooted at 13:53 in the middle of the E0 calibration; the half-finished `e0-g4-q3000` run was discarded and repeated; `scripts/e0.sh` got a `SKIP` list and `scripts/e1e2.sh` skips finished runs.
- Reboot also left every container exited; `scripts/up.sh` brought the stack back.
- `e1-g1-A-r2` was ladder-limited (no step above 200 ms up to 400 editors); the other two runs of that set had their knee at 400.
- Compaction contention (step 1 note) was not visible as a p99 outlier in the baseline runs (batch sizes 3-16, no step with server-side ack p99 spikes tied to it); not isolated separately.
- Stack state: the compose stack is torn down at the end of this step (`docker compose -p collab-backend down -v`); images are kept as a cache until step 4.
