# PROGRESS

Status: all 4 steps done (2026-12-11): headline runs, README, teardown (M7). The stack is torn down and no process of this repo is left.

## Steps
- [x] Spec: SPEC.md, LICENSE, .gitignore, package.json + package-lock.json, deploy/haproxy configs (validated with `haproxy -c`)
- [x] Step 1: core system and horizontal scaling (M1 + M2)
- [x] Step 2: observability, k6 harness, baseline capacity (M3 + M4)
- [x] Step 3: failure tests and optimizations (M5 + M6)
- [x] Step 4: headline runs, README, teardown (M7)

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
- Compaction contention (step 1 note): its effect on p99 was not measured separately in step 2 (no run varies `COMPACT_EVERY`); the baseline runs used the default.
- Stack state: the compose stack is torn down at the end of this step (`docker compose -p collab-backend down -v`); images are kept as a cache until step 4.

## Step 3 report (2026-12-10)

### What was built
- Failure harness `scripts/failure/` (run with `scripts/failure/run.ts <scenario> --gateways N --reps 5`; table and plot by `scripts/failure_summary.py` -> `results/failure_summary.md`, `results/failure_timeline.png`): scenarios `gateway-kill`, `redis-restart`, `pg-partition`, `gateway-kill-hash`; the verifier-backed audit, convergence check, quiescence check and unexpected-exit check decide each repetition. DESIGN.md section 16.
- Optimizations behind flags: O1 `BATCH_MS` (merged frames, one Redis publish per tick, merged log rows, ACK after publish), O2 `WS_COMPRESSION=1`, O3 `LB_MODE=hash`. Tests IT9 (batching), IT10 (room-open gap), IT11 (O2 negotiation).
- E4 `scripts/e4.sh` + `scripts/opt_summary.py` (`results/opt_summary.md`, `results/opt/summary.json`, `results/opt_p99.png`), E6 `scripts/e6-compaction.ts` (`results/compaction.json`), E1 with hash routing (`MODE=hash PREFIX=e1h CONFIG=hash-routing scripts/e1-recheck.sh`, `results/capacity_hash_summary.md`). DESIGN.md section 17, LOADTEST.md chapters E4, E1 hash, E6, final configuration.

### Results
- M5 (H1, H2): 5 of 5 repetitions pass in every scenario and gateway count (gateway-kill 2 and 4 gateways, gateway-kill-hash 2 and 4, redis-restart 2, pg-partition 2), about 764,000 acknowledged items, 0 missing, 0 left unacknowledged, no unexpected container exit. Kill: reconnect p50 0.23 s (4 gateways) / 0.84 s (2) with round robin, 1.14 s / 1.72 s with hash; longest ack latency 0.7 to 1.9 s; Postgres cut for 10 s: acks stall 10.4 s, no client closed, persist queue peak about 1,500; Redis restart: late-delivery window about 1.9 s.
- The 4-gateway kill first failed (2 of 5, then 6 of 6 with diagnosis): not a lost acknowledged edit, but a convergence bug (a room born between a publish and its commit never received that update). Fixed in 345ad5e with a deterministic test (IT10); after the fix 10 of 10 4-gateway kill repetitions pass. Evidence of the failing version stays in `results/failure/before-fix/`.
- M6 (F1) at 400 editors, 2 gateways, 3 runs each: baseline sync p99 104 ms [98-182]; O1 5/10/20 ms 104 / 146 / 159 ms (dropped); O2 309 ms (dropped, 76 % CPU against 68 %); O3 75 ms [57-78], gateway CPU 59 % (kept); O1 5 ms + O3 60 ms [56-68] (dropped, inside the spread of O3 and a lower host load).
- E1 with hash routing: 4 gateways 600 sustained editors [500-600] against 400 [400-500] with 2 gateways (1.5x); with round robin on the same day 500 [400-600] against 400 [400-500] (1.25x). Overlapping ranges, so weak evidence. 0 missing in all runs.
- E6: 50,000-row log loads in 275 ms (server) / 821 ms (client) against 65 / 433 ms from a snapshot; building that snapshot takes 74 s (63 to 83 s), 852 ms for 10,000 rows.
- F2: `taskset -c 19-21 npm test` on the final code: 13 files, 53 tests, all green, 34 s at load average 33 (`logs/final-test.log`). The final configuration (hash routing, no flags) is the one `gateway-kill-hash-g4.json` measured (5 of 5, 0 missing) after the last source change (345ad5e); no file under `src/` changed after it, so I did not repeat the kill test.

### Decisions (step 3)
- Final configuration for step 4: `LB_MODE=hash`, `BATCH_MS=0`, no compression, 0.4 vCPU gateways, `COMPACT_EVERY=500`. O1/O2 code stays in the repository behind their flags with tests; their rows are "What didn't work".
- Decision rule applied literally: O1+O3 is dropped because it is not better than O3 beyond the spread (rule added to `scripts/opt_summary.py`), although its median is lower and its runs started at a lower host load.
- Fixed offered load for E4: 400 editors on ladder A with 2 gateways, 80 % of the 500 the 2-gateway baseline sustained; one 240 s step per run.
- Compaction cost beyond 10,000 rows (74 s for 50,000) is recorded as a limit, not fixed; the 500-row trigger keeps logs far below it.

### Problems and notes
- The load average stayed at 20 to 73 during all runs; every number is a single-host number with k6 on the same host.
- E1 re-check with the fixed gateway (6 runs) and E1 with hash routing (6 runs) were made at a higher load than E1 (43 to 83 against 26 to 36), so they cannot be compared with the old baseline directly. Step 4 must state that and re-measure 1 gateway for the final configuration (the 1-gateway value so far is 350 [350-400] from the old gateway).
- The headline claim: "scaled to K nodes" needs at least 1.3x per doubling. Hash routing gives 1.5x from 2 to 4 gateways but the ranges overlap; 1 to 2 gateways with the final configuration is not yet measured. Failure evidence is solid: 4 gateways, node killed mid-session, 5 of 5 repetitions, 0 missing (about 127,000 acknowledged items per set).
- Stack state at the end of this step: torn down with `docker compose -p collab-backend down -v`; images stay as a cache until step 4. No background job is left.

## Step 4 report (2026-12-11)

### What was done
- E5 headline ladders with the final configuration (`LB_MODE=hash`, no batching, no compression, 0.4 vCPU gateways, `COMPACT_EVERY=500`): `scripts/e5.sh` (ladders A and B, 1/2/4 gateways, 3 repetitions, ids `e5a-*`, `e5b-*`), `scripts/e5-extend.sh` (1 gateway, ladder A, 12 steps, ids `e5x-*`), `scripts/e5-recheck-rr.sh` (same-day round-robin control, 1 gateway, ladder B, ids `e5r-*`). 24 runs, all valid, 0 missing acknowledged items.
- The 4-gateway kill test re-run on the final code and configuration: `npx tsx scripts/failure/run.ts gateway-kill-hash --gateways 4 --reps 5 --tag final` -> `results/failure/gateway-kill-hash-g4-final.json`: 5 of 5, 127,272 acknowledged items, 0 missing, 0 unacknowledged at the end, reconnect p50 1,277 ms [776-1,375].
- `scripts/make-tables.py` -> `results/summary.md` (capacity tables for the final and baseline configurations, the same-day control, scaling per doubling, per-run sustained values, failure, optimization and compaction tables); `scripts/plot_headline.py` -> `results/capacity_headline.png`; `results/capacity_p99_final.png` from `scripts/plot_capacity.py --config final --prefix e5`.
- LOADTEST.md chapter "E5 headline capacity" and the 24 run entries; README.md; DESIGN.md section 16 corrected (`fall 3`, not `fall 2`).

### Results (one shared 3-core host, k6 on the same host; load average at the start of the E5 runs 29 to 58)
- Sustained editors at p99 <= 200 ms, median [min-max] of 3, final configuration, 1 / 2 / 4 gateways: ladder B 500 [500-600] / 800 / 1000; ladder A 400 [350-450] / 500 / 600. Round-robin baseline (E1/E2, hours earlier): B 400 / 600 / 600, A 350 / 500 / 500.
- Headline: 4 gateways, ladder B, 1,000 editors on 200 documents: p99 168 / 173 / 173 ms in the three runs, p50 8-9 ms; knee at 1,200 (p99 243 / 263 / 274 ms). Gateways at 56-57 % of quota, k6 66-67 %, all containers 2.1 cores, gateway RSS 54-58 MiB.
- Scaling per doubling: ladder B 1.60x then 1.25x; ladder A 1.25x then 1.20x. Below 1.3x for the second doubling, so the headline claim does not say "scaled".
- Same-day control: 1 gateway, round robin, ladder B: 500 [500-500] (E2 gave 400 hours earlier; final configuration 500 [500-600]). So the one-gateway difference between E2 and E5 is the time of day or code changes since E2, not the load balancer. No same-day round-robin control for 2 and 4 gateways on ladder B (the attribution of the 2- and 4-gateway gains to hash routing rests on E4, E1 with hash routing and E5 together).
- 1-gateway ladder A with 8 steps was ladder-limited (no knee up to 400 editors in 3 of 3 runs); the 12-step re-run gave knee 500 / 400 / 450, sustained 450 / 350 / 400.
- Ladder A at 4 gateways is limited by k6 above 600 (76 % of its core at 600); 600 is a lower bound.

### Decisions (step 4)
- Ladder B gave the larger N at 4 gateways, so the headline claim uses it (1,000 editors, 200 documents, p99 173 ms).
- The headline claim says "ran on 1, 2 and 4 gateway nodes (2.0x the capacity of one node at 4)" and not "scaled" (SPEC section 12 rule, second doubling 1.25x).
- Added the extension runs (`e5x`) and the same-day control (`e5r`) beyond SPEC step 4 because the 8-step 1-gateway ladder ended before its knee, and because the E2-to-E5 difference at 1 gateway needed a control.
- `scripts/failure/run.ts --tag final` keeps the step-3 result file and writes the re-run beside it.
- The README tables are copied from `results/summary.md`, `results/failure_summary.md` and `results/opt_summary.md`; the commands are named next to each.

### Problems and notes
- `scripts/up.sh` failed twice in the first pass of `scripts/e5.sh` (before `e5a-g4-A-r3` and `e5b-g1-B-r1`); the output went to /dev/null so the cause is unknown (probably the Docker build or `--wait` timing out at load average 40+). The two runs were made at the end by running `scripts/e5.sh` again (resumable); it now keeps `up.sh` output in `logs/up-<run>.log`. No later failure.
- Not isolated: why the 2 to 4 gateway step is below 1.3x (shared cores and k6 are close to their limits there, but no experiment separates them), and why compaction cost is super-linear above 10,000 rows.
- Fresh-clone check (README reproduce commands, run once end to end in a new `git clone` of this repository, 2026-12-11): `npm ci` (139 packages), `scripts/make-env.sh`, `scripts/up.sh 2 rr`, `taskset -c 19-21 npm test` (13 files, 53 tests, all passed, 28.7 s at load average about 40), `scripts/run-ladder.sh smoke A STEPS=1 STEP_EDITORS=20 STEP_S=60 DOCS=4` (valid, 20 editors, audit 0 missing), `python3 scripts/make-tables.py` with the system Python 3.13 (stdlib only), `scripts/down.sh`. The clone sits in the session scratchpad and was not deleted.
- Teardown: `scripts/down.sh` (`docker compose -p collab-backend down -v --remove-orphans`, then the gateway image removed). No container, volume, network or process of this repo is left.
