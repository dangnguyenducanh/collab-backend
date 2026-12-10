# collab-backend

A real-time collaborative editor backend (Yjs over WebSockets, Redis fan-out, Postgres log and snapshots), built to be measured under load and while servers are killed.

## 1. Project Introduction

**What it is.** A backend for real-time collaborative text editing. Browsers (and k6 load generators) connect over WebSockets to stateless Node gateways behind HAProxy. Edits are Yjs updates (a CRDT, so concurrent edits merge to the same text on every client). Gateways fan updates out to each other through Redis pub/sub, and Postgres (an append-only update log plus snapshots) is the only source of truth. Presence (online users, cursors), JWT auth, document rooms and a small web editor are included.

**The problem.** Most small web projects have no numbers. I wanted one where I can say how many concurrent editors it carries at what latency, how that changes from 1 to 2 to 4 gateway nodes, and what happens to acknowledged edits when a gateway is killed, Redis restarts or Postgres is cut off.

**Why I built it.** To learn how a real-time system behaves under load and failure, and to be able to explain every line of it: the write path, what an "acknowledged" edit means, and why each design choice is there (`DESIGN.md`).

**Headline result.** With four gateway nodes (0.4 vCPU each), 1,000 concurrent editors across 200 documents held p99 end-to-end sync latency at 173 ms (p99 168 to 173 ms over 3 runs), and 0 acknowledged edits were lost in any of the 891,321 acknowledged items of the failure tests, including 5 of 5 runs where a gateway was killed mid-session on 4 gateways. Capacity grew 2.0x from 1 to 4 nodes on that ladder, but only 1.25x from 2 to 4, below my 1.3x-per-doubling rule, so I say the system "ran on 1, 2 and 4 nodes" and not "scaled to 4 nodes". Everything was measured on one shared 3-core machine (cores 19-21) that other users load at the same time (load average 29 to 61 during the headline runs), with the k6 load generator on the same machine and each gateway node capped at 0.4 vCPU. The numbers show how this system behaves under those conditions. They are not what a dedicated server would do.

## 2. Project Overview, Features and Results

**Features.**
- Yjs sync protocol over WebSockets with my own ACK layer: an ACK means "committed in Postgres"; clients keep unacknowledged updates and resend them after a reconnect.
- Presence (cursors, online users), JWT auth with document access control (owner, members, link access), document rooms, a minimal web editor (CodeMirror).
- Horizontal scaling: N stateless gateways behind HAProxy (round robin, or consistent hashing on the document path), Redis pub/sub per document, Postgres catch-up after Redis gaps, snapshot compaction under an advisory lock.
- Observability: Prometheus metrics, a provisioned Grafana dashboard, JSON logs, an OpenTelemetry trace of one edit across two gateways.
- A k6 ladder load test, a failure-test harness with a mechanical lost-edit audit, and opt-in optimizations (batching, compression, hash routing) with before/after numbers.

### 2.1 Architecture

```mermaid
flowchart LR
  subgraph clients
    B1[browser / k6 editor A]
    B2[browser / k6 editor B]
  end
  B1 & B2 -->|WebSocket /ws/docId| LB[HAProxy<br/>consistent hash on path, or round robin]
  LB --> G1[gateway 1<br/>Y.Doc per open document]
  LB --> G2[gateway 2]
  LB --> GN[gateway N]
  G1 & G2 & GN <-->|publish / subscribe<br/>one channel per document| R[(Redis<br/>fan-out only)]
  G1 & G2 & GN -->|group commit, load, compaction| P[(Postgres<br/>update log + snapshots)]
  P -. catch-up after a Redis gap .-> G1
  PR[Prometheus] -->|scrape /metrics| G1 & G2 & GN
```

- A **gateway** is a Node process that holds one `Y.Doc` per open document and speaks the Yjs sync protocol over WebSockets. Everything it knows can be rebuilt from Postgres.
- **ACK means committed in Postgres.** A client keeps every update until it is acknowledged and resends all pending updates after a reconnect. Yjs updates are idempotent, so at-least-once delivery is safe, and a gateway that dies cannot lose an acknowledged edit.
- **Redis is a bus, not storage.** It may lose messages; a gateway repairs that by re-reading Postgres (catch-up after a reconnect, a second catch-up 2 s later, a RESYNC after a publish outage, and a state-vector request when a room opens).
- **Postgres writes are group-committed** (one batch in flight, whatever arrives meanwhile is the next batch). **Compaction** folds the log into a snapshot under a Postgres advisory lock, so a concurrent append cannot be deleted by mistake.
- No Kubernetes on this host: N gateway containers behind HAProxy through `docker compose --scale gateway=N`.

The full explanation, line by line, is in `DESIGN.md`; the wire protocol is section 3, the write path section 4, compaction section 8.

### 2.2 Method

- **Load generator:** k6 1.4.0 (`grafana/k6` image) with `k6/websockets`, pinned to core 21. One VU hosts 20 editors, each its own WebSocket. An editor appends a token `<13-digit ms>:<editor>;` every 0.5 s on a timer (open loop, so a slow server cannot slow the offered load down). k6 cannot import Yjs, so `loadtest/k6/yjs-lite.js` is a hand-written Yjs update encoder and decoder; a unit test checks it byte for byte against Yjs 13.6.33 on 1,000 random cases.
- **Ladders:** a ladder adds a fixed number of editors every 45 s; only the last 30 s of a step count. Ladder A: 50 documents, editors per document grow. Ladder B: 5 editors per document, documents grow. Knee = first step with p99 > 200 ms. 1, 2 and 4 gateways, 3 repetitions each, node counts interleaved across repetitions.
- **Validity rules per step and run:** k6 at most 85 % of its core, at least 5,000 latency samples, at least 99.9 % of edits acknowledged, no decode errors, WebSocket errors at most 0.1 % of editors, all project containers together at most 2.7 cores, and the audit finds 0 missing. A run that fails stays in `LOADTEST.md`, marked invalid. Host load average is recorded at the start and end of every run.
- **Node size:** each gateway container is capped at 0.4 vCPU (10 ms CFS period), because three cores cannot give four full nodes anything to scale into. A calibration (E0 in `LOADTEST.md`) showed 0.3 and 0.25 vCPU were worse, not better.
- **Audit:** k6 prints every editor's last acknowledged clock; `scripts/verify.ts` merges snapshot and log from Postgres and checks that the state vector covers it. A negative control that deletes one row must report exactly one missing item.
- **Server-side latency is not the number I report.** One gateway at 500 editors had a server-side sync p99 of 7 ms and an end-to-end p99 of 202 ms: the waiting happens in socket queues while the process is throttled by its CPU quota, before the server's clock starts.
- **Observability** (kept light): Prometheus (14 dashboard panels, all with data, `results/obs-check.json`), a provisioned Grafana dashboard (`results/grafana-dashboard.png`), JSON logs, and an OpenTelemetry trace of one edit across two gateways (7 spans, `results/trace-edit.txt`, `results/trace-edit.png`).

### 2.3 Capacity: concurrent editors at p99 sync latency <= 200 ms

Sync latency is end to end: an editor on client A writes a token with a millisecond timestamp, an editor on client B decodes it, and k6 subtracts (same process, same clock, 1 ms resolution). "Sustained editors" is the last valid ladder step whose p99 is at most 200 ms. Median of 3 runs, min-max in brackets, final configuration (consistent-hash routing, no batching, no compression). Source: `results/summary.md`, written by `python3 scripts/make-tables.py` from `results/capacity.csv`; per-run detail for every run is in `LOADTEST.md`.

| ladder | gateway nodes | sustained editors | documents | sync p50 / p95 / p99 at that step (ms) | gateway CPU (% of 0.4 vCPU) | k6 CPU (% of its core) | load average at start |
|---|---|---|---|---|---|---|---|
| B: 5 editors per document | 1 | 500 [500-600] | 100 | 20 / 122 / 165 | 95 | 45 | 45-55 |
| B | 2 | 800 [800-800] | 160 | 4 / 92 / 149 | 72 | 55 | 29-58 |
| **B** | **4** | **1000 [1000-1000]** | **200** | **8 / 132 / 173** | 56 | 66 | 36-55 |
| A: 50 documents | 1 | 400 [350-450] | 50 | 10 / 117 / 166 | 87 | 48 | 38-52 |
| A | 2 | 500 [500-500] | 50 | 5 / 54 / 97 | 66 | 60 | 29-46 |
| A | 4 | 600 [600-600] (k6-limited above this) | 50 | 17 / 83 / 130 | 51 | 76 | 42-54 |

- The 4-gateway, 1,000-editor step has p99 of 168, 173 and 173 ms in the three runs. The next step (1,200 editors) has p99 of 243, 263 and 274 ms, so the knee is at 1,200.
- Scaling per doubling of gateways (ratio of medians): ladder B 1.60x (500 to 800) then 1.25x (800 to 1000); ladder A 1.25x then 1.20x. From 1 to 4 nodes: 2.0x on B and 1.5x on A. That is below 1.3x for the second doubling, so I do not write "scaled to 4 nodes". Source: the "Scaling per doubling" table in `results/summary.md`.
- Baseline for comparison: the first configuration (round-robin load balancer) gave 400 / 600 / 600 on ladder B and 350 / 500 / 500 on ladder A for 1 / 2 / 4 nodes (`results/summary.md`, measured hours earlier at load average 26-73). For one node a same-day round-robin control gave 500 [500-500], like the final configuration, so the +100 at one node is the time of day or later code changes, not the load balancer; I did not run same-day round-robin controls for 2 and 4 nodes on ladder B (LOADTEST.md, "E5").
- At 4 nodes the gateways are at 51-56 % of their CPU quota at the sustained step, k6 at 66-76 % of its core and all containers together at 2.1 cores of the 3 shared ones. So the ceiling there is the shared machine, not a node's quota. I did not isolate the cause.
- Acknowledged-edit audit: 0 missing in all 24 headline runs and in all 82 run summaries in `results/runs/`, including steps far past the knee.

![Sustained editors, round robin against hash routing](results/capacity_headline.png)

![p99 sync latency and gateway CPU against editors, final configuration](results/capacity_p99_final.png)

(`python3 scripts/plot_headline.py` and `python3 scripts/plot_capacity.py --config final --prefix e5 --out results/capacity_p99_final.png`. Hollow markers are steps marked invalid, mostly because k6 was above 85 % of its core. For one node on ladder A the plot also contains the 8-step runs, which ended at 400 editors before their knee; the table uses the 12-step re-run.)

### 2.4 Failure tests: no acknowledged edit lost

40 real Yjs clients on 8 documents through HAProxy, 8 edits per second each for 60 s, a fault at t = 20 s. A repetition passes only if the verifier finds every acknowledged Yjs id in Postgres, every client's text equals the text rebuilt from Postgres, nothing is left unacknowledged, and no other container exited. 5 repetitions per row. Source: `results/failure_summary.md` and `results/failure/*.json`, from `scripts/failure/run.ts` and `python3 scripts/failure_summary.py`.

| fault | gateways | routing | passed | acknowledged items | missing | reconnect p50 (ms) | longest ack latency (ms) |
|---|---|---|---|---|---|---|---|
| gateway killed (SIGKILL) | 2 | round robin | 5/5 | 127,235 | 0 | 844 | 1,127 |
| gateway killed | 4 | round robin | 5/5 | 127,446 | 0 | 227 | 1,144 |
| gateway killed | 2 | hash | 5/5 | 127,228 | 0 | 1,722 | 1,854 |
| gateway killed | 4 | hash | 5/5 | 127,119 | 0 | 1,144 | 1,356 |
| gateway killed, re-run on the final code | 4 | hash | 5/5 | 127,272 | 0 | 1,277 | 1,514 |
| Redis restarted | 2 | round robin | 5/5 | 127,657 | 0 | no disconnect | 463 |
| Postgres cut off for 10 s | 2 | round robin | 5/5 | 127,364 | 0 | no disconnect | 10,414 |

891,321 acknowledged items in total, 0 missing, 0 left unacknowledged. A killed gateway's clients are back on another gateway after 0.2 to 1.7 s (reconnect p50 by row, table above); with Postgres cut off, acknowledgements stop for the 10 s of the cut (that is the design: an ACK means committed in Postgres) and the gateway queues about 1,500 updates meanwhile. With consistent hashing only the dead node's documents moved (15 of 15 repetitions, `results/failure_summary.md`). The failure tests also found one real bug, described under "What didn't work".

![Gateway kill timeline](results/failure_timeline.png)

### 2.5 Optimizations, one flag each (2 gateways, 400 editors for 240 s, 3 runs each)

Source: `results/opt_summary.md`, from `scripts/e4.sh` and `python3 scripts/opt_summary.py`. Host load average 30-58.

| variant | sync p50 (ms) | sync p99 (ms) | gateway CPU (% of quota) | verdict |
|---|---|---|---|---|
| baseline (round robin) | 4 | 104 [98-182] | 68 | |
| O1 batching, 5 ms | 12 | 104 [98-171] | 64 | dropped, p99 not better |
| O1 batching, 10 ms | 23 | 146 [103-235] | 68 | dropped |
| O1 batching, 20 ms | 40 | 159 [133-181] | 68 | dropped |
| O2 permessage-deflate | 7 | 309 [277-319] | 76 | dropped, p99 about 3x worse |
| **O3 consistent-hash routing** | 3 | **75 [57-78]** | 59 | **kept** |
| O1 5 ms + O3 | 7 | 60 [56-68] | 55 | dropped, no gain over O3 beyond the spread |

### 2.6 What didn't work

Each item is a real attempt or finding, with the numbers and where they are.

- **Compression.** `permessage-deflate` on 30 to 100 byte messages: p99 went from 104 ms to 309 ms and gateway CPU from 68 % to 76 % of its quota, with the same wire volume (0.21 MB/s). Dropped (`results/opt_summary.md`).
- **Batching.** Merging updates for 5, 10 or 20 ms cut outgoing messages (6,385 per second down to 5,087, 4,750 and 4,278) but p99 stayed or got worse (104, 146, 159 ms against 104 ms) and p50 rose by about the window. At 16 updates per second per document a 5 ms window rarely holds two updates. This is only tested at one load, not at the knee. Dropped.
- **Round-robin routing did not scale from 2 to 4 gateways.** Sustained editors 500 to 500 (ladder A) and 600 to 600 (ladder B), 1.0x. Hash routing gave 1.2x and 1.25x for the same step. I did not isolate why; the CPU and p99 drops are measured, the mechanism (every gateway applying every update) is my reasoning.
- **A convergence bug that the failure tests found.** Killing a gateway on 4 gateways failed 2 of 5 repetitions and then 6 of 6 once I added diagnosis: no acknowledged edit was missing, but one or two clients ended with a document lacking most edits of three or four authors. Cause: a room opened between another gateway's publish and its commit was born with a hole. Fix: a new room asks its peers for the state-vector difference. After the fix the 4-gateway kill passed 15 of 15 repetitions (round robin 5, hash routing 5, and hash routing again on the final code 5). The failing version's evidence is in `results/failure/before-fix/` and `results/failure_summary.md`.
- **A flaky Redis-restart test.** The integration test that restarts Redis during editing failed about one run in four (counted while debugging; no results file) until I added a second catch-up 2 s after reconnect and a RESYNC envelope. It then passed in a loop and in later suite runs. The residual risk (a commit slower than 2 s after a lost publish) is in `DESIGN.md` section 15.
- **The load balancer's health check evicted a busy gateway.** At its CPU quota a gateway answered `/healthz` slowly, HAProxy marked the only server down and closed its sockets (`e0-g1-q4000-s1`: 564 WebSocket errors, run invalid). I raised the check timeout to 4 s and `fall` to 3. It happened once more past the knee in `e1-g2-A-r1` (391 sessions dropped). The check stays liveness-only, because a check that followed Postgres would evict every client during a Postgres outage.
- **A concurrency test that missed a real race.** With the shared advisory lock removed from `append_updates`, my 5,000-append stress test found a lost acknowledged update in only 2 of 8 runs; the deterministic lock test failed every time (`results/mutation-nolock.json`). So the stress test is a weak detector and the deterministic test is the real guard.
- **Lower node quotas.** Four gateways at 0.3 and 0.25 vCPU sustained 400 editors, the same as one node at 0.4, against 800 at 0.4 (E0 in `LOADTEST.md`).
- **Decoding every update in k6** used 86 % of its core at 500 editors; sampling every 4th update brought it to 62 %. The top steps of the 4-gateway ladders are still k6-limited and are marked invalid instead of being counted.
- **Compaction cost grows faster than the log.** 852 ms for 10,000 rows, 74 s (63 to 83 s) for 50,000, while the exclusive lock blocks appends to that document (`results/compaction.json`). A snapshot makes loading a 50,000-row document 4 times cheaper in the server (275 against 65 ms), but I did not find where the super-linear cost sits. The default of one compaction per 500 committed rows keeps logs far below that region.
- **Host noise.** Same configuration, different hours: one node on ladder B sustained 400 in E2 and 500 in the same-day control, and the three 2-gateway E1 re-check runs gave 500, 400 and 400 editors at a start load average of 43, 65 and 83. Every comparison across hours in this repository carries that caveat.

## 3. Tech Stack, APIs, and Other Resources

- **Languages and runtime:** TypeScript on Node 22 (gateway, client provider, web editor, tools), JavaScript for k6 scripts, Python 3 (matplotlib) for tables and plots, SQL/PL/pgSQL for the schema.
- **Libraries:** Yjs 13.6.33, y-protocols, lib0, `ws`, `ioredis`, `pg`, `jose` (JWT), `pino`, `prom-client`, OpenTelemetry API/SDK/OTLP exporter, CodeMirror 6 and `y-codemirror.next` (web editor), vitest and Playwright core (tests), esbuild, tsx. Exact versions are pinned in `package.json` / `package-lock.json`. The Yjs sync wire protocol follows y-protocols; the ACK layer, rooms, store and bus are my own code.
- **Infrastructure (official images, Docker Compose):** HAProxy 3.0, Postgres 17, Redis 7.4, Prometheus 3.5, Grafana 12.1, Jaeger all-in-one 1.76, `grafana/k6` 1.4.0.
- **External APIs and datasets:** none. All load is synthetic and generated by k6 or by the failure harness; no dataset is downloaded.
- **Papers and specs:** the YATA CRDT behind Yjs (Nicolaescu et al., "Near Real-Time Peer-to-Peer Shared Editing on Extensible Data Types", 2016); the WebSocket protocol (RFC 6455); W3C Trace Context for the trace header.

## 4. Getting Started: Setup and Running Instructions

Needs Docker with Compose v2, Node 22, and Python 3 with matplotlib (`python3 -m pip install -r scripts/requirements.txt`) for the tables and plots. `compose.yaml` pins the containers to CPU cores 19, 20 and 21 (my machine's shared set); on another machine edit the `cpuset` lines to cores you have. Chrome is optional (one test skips with a warning without it).

```
npm ci
scripts/make-env.sh                     # random secrets into .env (never overwritten)
scripts/up.sh 2 rr                      # stack with N gateways and rr | hash routing
npm test                                # unit + integration tests against that stack
scripts/run-ladder.sh smoke A STEPS=1 STEP_EDITORS=20 STEP_S=60 DOCS=4    # 60 s k6 smoke with the audit
scripts/down.sh                         # containers, volumes and the gateway image
```

The measurements in this README:

```
scripts/e5.sh                           # headline: ladders A and B, 1/2/4 gateways, 3 runs each, final configuration (about 2.5 h)
scripts/e5-extend.sh                    # 12-step ladder A for one gateway
scripts/e5-recheck-rr.sh                # same-day round-robin control, one gateway, ladder B
scripts/e1e2.sh                         # baseline (round robin) ladders, about 2 h
scripts/up.sh 4 hash && npx tsx scripts/failure/run.ts gateway-kill-hash --gateways 4 --reps 5   # failure test (also: gateway-kill, redis-restart, pg-partition)
scripts/e4.sh                           # optimizations at a fixed load
scripts/up.sh 1 rr && npx tsx scripts/e6-compaction.ts   # compaction cost
python3 scripts/make-tables.py          # results/summary.md from results/
python3 scripts/failure_summary.py && python3 scripts/opt_summary.py && python3 scripts/plot_headline.py
```

Observability: `scripts/up.sh 2 rr obs` adds Grafana (http://127.0.0.1:18745) and Jaeger (http://127.0.0.1:18746). The web editor is at http://127.0.0.1:18741 after `scripts/up.sh`. Ports are bound to loopback only. A load run empties the tables and restarts the gateways first, so runs do not depend on each other.

Where things are: `SPEC.md` (the plan and decisions), `DESIGN.md` (how it works), `LOADTEST.md` (every load-test run, valid or not, with its configuration), `PROGRESS.md` (build log and decisions), `results/` (committed summaries; raw per-second samples are gitignored), `src/` (gateway, client provider, web editor), `loadtest/k6/` (k6 scripts), `tests/` (unit and integration tests).

## 5. How to Contribute and Report Issues

Open a GitHub issue for bugs or questions and a pull request for changes. Before a pull request, run `npm run typecheck`, `npm run build` and `npm test` (with the stack from `scripts/up.sh 2 rr` running) and make sure all tests pass. If you change anything that touches the write path, add or keep a test that fails without the change: the deterministic compaction-lock test is an example. A change that claims a performance effect needs a run in `LOADTEST.md` format (configuration, host load average, 3 repetitions) and an audit with 0 missing. To report a security problem, please use a GitHub security advisory on the repository instead of a public issue.

## 6. Conclusion and License

**What the project shows.** A CRDT editor backend can be made to lose no acknowledged edit across a gateway kill, a Redis restart and a 10 s Postgres cut, by making "acknowledged" mean "committed in Postgres", treating Redis as a lossy bus and repairing it from the log. Measured end to end it carries 1,000 editors at p99 173 ms on four 0.4 vCPU nodes on one shared host, and consistent-hash routing was the one optimization that paid off in my tests (p99 104 to 75 ms at 400 editors on 2 nodes).

**Limits.**

- **One shared machine.** Three cores, other users' load average of 29 to 61 during the headline runs, k6 and the whole stack on those same cores. The numbers are relative (1 against 2 against 4 nodes, one configuration against another) on this machine, not capacity planning for any other.
- **0.4 vCPU nodes.** A "node" is a CPU-capped container, not a machine. Adding nodes adds CPU quota, but the cores underneath are shared, which is why 4 nodes do not give 4 times the editors.
- **Single instances of Postgres and Redis.** No failover is tested; the failure tests cover a gateway kill, a Redis restart and a 10 s Postgres partition injected by the Docker CLI.
- **Synthetic editors.** Each k6 editor appends a short ASCII token at 2 Hz. Real typing has different patterns, deletes, selections and larger documents; the failure harness uses real Yjs clients with random inserts and deletes, but at 40 clients.
- **Resolution and clocks.** Sync latency has 1 ms resolution and uses one clock because k6 and its editors share a process.
- **Hot documents.** Hash routing puts a whole document on one node; a few very hot documents would load one node more than the others. Not tested.
- **Compaction on huge logs** stalls the document (74 s for 50,000 rows); the 500-row trigger is what keeps it away.
- **Presence** is not stored: after a gateway crash a ghost cursor stays up to 30 s on other gateways.
- **Auth** is a dev login (anyone can mint a token) with real document access control; no TLS, no rate limits beyond the per-connection token bucket.
- **The O1 and O2 results hold for one fixed load** (400 editors, 2 nodes); I did not test them at the knee.

**Next steps.** Run the ladders on separate machines for the generator and the gateways, isolate why 2 to 4 nodes gives below 1.3x, find where compaction cost becomes super-linear and make it incremental, test batching and compression at the knee, and test Postgres and Redis failover.


**License.** MIT, see `LICENSE`. Third-party packages and container images keep their own licences.
