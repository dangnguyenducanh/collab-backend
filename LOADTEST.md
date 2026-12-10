# LOADTEST

One entry per load-test run, valid or not, in the order the runs were made. Method: SPEC.md section 9; harness: `scripts/run-ladder.sh`.
All numbers are from one shared 3-core host (cores 19-21) whose load average from other users is far above 1, with the load generator on the same host:
they show how this system behaves under those conditions, not what a dedicated machine would do. Sync latency is measured end to end by k6 (timestamp
inside the token written by editor A, compared at editor B in the same k6 process; 1 ms resolution).

## E0 conclusion (calibration, 2026-12-10)

Six calibration ladders (30 s steps, 15 s windows, config `calib`) decided the harness settings; the entries are below with the other runs.
- **Gateway quota stays 0.4 vCPU (4000 us per 10 ms).** Four gateways at 0.3 vCPU (`e0-g4-q3000-s4-B`) and 0.25 vCPU (`e0-g4-q2500-s4-B`) reached a sustained 400 editors, the same as one node at 0.4 vCPU, while four nodes at 0.4 vCPU reached 800 (`e0-g4-q4000-s4-B`, k6 at 65 % of its core there). A lower quota does not make the generator less of a limit, it only makes the gateways weaker.
- **`LATENCY_SAMPLE_EVERY` 4 for the larger ladders.** The first calibration run decoded every update (`e0-g1-q4000-s1`): k6 used 86 % of its core at 500 editors; decoding every 4th update (`e0-g1-q4000-s4-A`) used 62 % at the same 500 editors, with the same gateway load. Low steps need enough samples (5,000 in the 30 s window), so the 1-gateway ladders sample every 2nd update and 2 and 4 gateways every 4th.
- **k6 is the limit of the 4-gateway ladders.** With one core for k6, it passes 85 % of that core at about 1,300 editors in ladder B (about 14,000 messages/s through the gateways) and at about 650 in ladder A (every edit is delivered to 9 or more other editors; the E1 runs below show 75 % at 600 and 88 % at 700). So the top steps of the 4-node ladders are generator-limited; they are marked invalid in the step tables instead of being used.
- **Problem found by the first run, fixed:** HAProxy health checks (1 s timeout) failed on a gateway at its CPU quota, HAProxy marked the only server down and `shutdown-sessions` dropped all sockets (`e0-g1-q4000-s1`, INVALID, kept below). Fix: `timeout check 4s`, `fall 3` (DESIGN.md section 12).
- **Cheaper k6 hot path:** one pre-built tags object per step and a once-a-second flush of the received-frame counter (k6 CPU 86 % to 62 % together with sampling, same 500 editors).
- Steps for E1 and E2 (`scripts/e1e2.sh`): ladder A 1 gateway 8 steps of 50 editors (sample 1/2), 2 and 4 gateways 8 steps of 100 (sample 1/4); ladder B 1 gateway 7 steps of 100 (sample 1/2), 2 and 4 gateways 8 steps of 200 (sample 1/4); 45 s steps, 30 s window. Three repetitions each, node counts interleaved (up, down, up).
- Host: a reboot at 13:53 interrupted the calibration (the `q3000` run was repeated from scratch); load average at the start of runs was 30-65 in this window.

## E1 and E2 summary (baseline configuration, 2026-12-10, 18 runs)

Commands: `scripts/e1e2.sh` (log `logs/e1e2.log`), `scripts/summarize-run.ts` per run, then
`PYTHONNOUSERSITE=1 ~/miniconda3/envs/swecy/bin/python scripts/capacity_summary.py` (writes `results/capacity_summary.md`) and `scripts/plot_capacity.py` (`results/capacity_p99.png`).
Baseline = round-robin load balancer, no batching, no compression, gateways at 0.4 vCPU, k6 and everything else on the same 3 cores, host load average 26-73 at the start of the runs.
Ladder A = 50 documents, editors per document grow; ladder B = 5 editors per document, documents grow. "Sustained editors" = the last valid step below the knee with p99 <= 200 ms.

| ladder | gateways | runs | sustained editors median [min-max] | knee (first p99 > 200 ms) per run | sync p50 / p99 ms at the sustained step | ack p99 ms | gateway CPU % of 0.4 vCPU | k6 CPU % | total cores | msgs/s in+out | load avg start | all runs valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| A | 1 | 3 | 350 [350-400] | 400, none, 400 | 4 / 136 | 691 | 84 | 44 | 1.04 | 5592 | 33, 36, 30 | True |
| A | 2 | 3 | 500 [500-500] | 600, 600, 600 | 10 / 171 | 594 | 76 | 59 | 1.64 | 10790 | 26, 36, 30 | True |
| A | 4 | 3 | 500 [500-500] | 600, 600, 600 | 9 / 143 | 450 | 62 | 62 | 2.12 | 10847 | 29, 36, 30 | True |
| B | 1 | 3 | 400 [400-400] | 500, 500, 500 | 1 / 123 | 714 | 79 | 36 | 0.94 | 4787 | 34, 34, 37 | True |
| B | 2 | 3 | 600 [600-600] | 800, 800, 800 | 4 / 139 | 334 | 75 | 45 | 1.41 | 7097 | 26, 32, 37 | True |
| B | 4 | 3 | 600 [600-800] | 1000, 800, 800 | 5 / 129 | 686 | 59 | 47 | 1.79 | 7052 | 33, 38, 73 | True |

What the numbers say (every figure above and below is from `results/capacity.csv` / `results/runs/*.json`):
- **One to two gateways scales, two to four does not, on this host.** Sustained editors, ladder B: 400 (1 gateway) -> 600 (2) -> 600 (4; one run of three reached 800); ladder A: 350 -> 500 -> 500. That is about 1.5x for the first doubling and 1.0x for the second. Under the rule I set in SPEC section 12 (less than 1.3x per doubling: do not write "scaled"), the baseline does not support a scaling claim beyond 2 nodes.
- **The knee is not gateway CPU saturation at 4 nodes.** At the 4-gateway knee (ladder B, 800 to 1000 editors) the gateways used 69 to 76 % of their quota, k6 60 to 72 % of its core, and all project containers together 2.2 to 2.45 cores of the 3 shared ones; Postgres used 9 to 13 % and Redis 9 to 10 % of a core, HAProxy 27 to 32 %. With 1 gateway the knee comes with the gateway at 93 % of its quota. So the four-node ceiling is set by the shared cores (and by k6 near the top), not by a gateway running out of its cap. I did not run an experiment that separates those two causes; the hash-routing and batching runs of step 3 change the load on the same cores and will say more.
- **Server-side latency is far below client-side latency at the knee.** One gateway, ladder B, 500 editors: `collab_sync_latency_seconds` p99 is 7 ms on the server (origin receive to recipient socket write), end-to-end p99 in k6 is 202 ms, event-loop lag p99 430 ms. The delay is accumulated before the server clock starts (kernel socket queues while the process is throttled by the CFS quota or busy), so server-side histograms alone would have hidden the knee. This is why the latency number I report is the end-to-end one.
- **Hash routing is not the cause of the flat 2 to 4 node result and is not tested here.** All baseline runs use the round-robin load balancer, so every gateway holds a room for almost every document and applies every update (`LB_MODE=hash` is optimization O3 in step 3).
- **Ladder A at 4 nodes is generator-limited above about 600 editors** (k6 at 75 % at 600, 88 % at 700, 90 % at 800), so its knee (600 editors in all three runs) is partly k6's.
- **Nothing was lost.** The acknowledged-edit audit found 0 missing in all 25 runs of `results/capacity.csv` (smoke, calibration, E1, E2), including the steps far past the knee (p99 of several seconds).
- **An overloaded gateway is evicted by HAProxy.** In `e1-g2-A-r1` one of two gateways, past its knee, failed three health checks in a row (4 s timeout; HAProxy log: "Layer7 timeout, check duration: 3999ms") and HAProxy dropped its 391 sessions. The k6 editors do not reconnect, so the remaining steps of that run are invalid (the step table says "gateways report 400 connections"), but steps below the knee are unaffected. That is why `summarize-run.ts` now invalidates a whole run for socket trouble only when it hit a step before the knee. This is what an LB health check does to a node that cannot answer in time; I kept it (liveness check) and note it as a failure mode.
- **One ladder-limited run.** `e1-g1-A-r2` showed no step above 200 ms up to 400 editors (the ladder ends there), while the other two 1-gateway ladder A runs had their knee at 400 (p99 243 and 278 ms); sustained editors for 1 gateway ladder A is therefore 350 [350-400].
- Run-to-run: the sustained value is identical in all three runs for 5 of the 6 sets; ladder B at 4 gateways gave 800, 600, 600 (loads at the start 33, 38 and 73; the 73 run, `e2-g4-B-r3`, was not repeated because it is below 2x the median start load of its set, 38). Host load average at the start of the 18 runs was 26 to 73.
- Gateway memory (mean over a step) stayed between 43 and 124 MiB (limit 512 MiB), so memory is not a constraint at these loads.

## E1 re-check after the room-open fix (2026-12-10, 6 runs, config `baseline-fixed`)

The failure tests (DESIGN.md section 16) found that a room opened on a gateway while other gateways were editing the same document could be born without a few in-flight updates and then stay deaf to everything built on them. The k6 ladders open rooms in exactly that way (new editors join documents that other gateways already serve), and the k6 editors have a per-editor update chain, so an editor whose update was missed in a new room was silently not delivered to that gateway's clients from then on. That could make the E1 and E2 baseline capacity too high (less delivered work). To see whether it did, I re-ran ladder A with the fixed gateway for 2 and 4 gateways, 3 repetitions each, same ladders and settings as E1 (`scripts/e1-recheck.sh`, entries `e1f-*` below; the summary regenerates with `scripts/capacity_summary.py --config baseline-fixed --prefix e1f --out results/capacity_recheck_summary.md`).

| ladder | gateways | sustained editors per run (load average at start) | median [min-max] | E1 baseline (old gateway, load 26-36) |
|---|---|---|---|---|
| A | 2 | 500 (43), 400 (65), 400 (83) | 400 [400-500] | 500 [500-500] |
| A | 4 | 600 (48), 500 (48), 400 (74) | 500 [400-600] | 500 [500-500] |

Reading: the numbers do not show that the old gateway inflated the baseline. The new runs were made at a host load average of 43 to 83 against 26 to 36 for the old ones, and within the new set the sustained value falls as the load average at the start rises (two gateways: 500, 400, 400 at load 43, 65, 83), which is what a noisy shared host does. I cannot separate a load effect from a code effect with these 6 runs, and I did not repeat the old code at today's load. What I can say: one 4-gateway run reached 600 (old runs: 500) while the 2-gateway runs reached no more than 500, 2 to 4 gateways still does not scale 1.3x per doubling in the median (500 to 500 old, 400 to 500 new), and the acknowledged-edit audit shows 0 missing in all six runs. The headline runs of step 4 use the fixed gateway anyway.

## E4 optimizations at a fixed load (2026-12-10, 21 runs, configs `e4-*`)

Question: does batching (O1), compression (O2) or consistent-hash routing (O3) lower latency at a load the baseline can carry? Method (`scripts/e4.sh`, summary `PYTHONNOUSERSITE=1 ~/miniconda3/envs/swecy/bin/python scripts/opt_summary.py` -> `results/opt_summary.md`, `results/opt/summary.json`, `results/opt_p99.png`): 2 gateways at 0.4 vCPU, ladder A (50 documents), one step of **400 editors for 240 s** (80 % of the 500 editors the 2-gateway baseline sustained in E1), 3 repetitions per variant, the order of the variants rotated between repetitions. Every run: 0 missing acknowledged items, all steps valid. O2 really was on: 400 of 400 connections of each `o2` run negotiated `permessage-deflate` (0 in the baseline runs). Host load average at the start of the runs: baseline 52.6, o1-5 50.8, o1-10 47.9, o1-20 55.9, o2 58.1, o3 49.1, o1+o3 30.4 (medians).

| variant | sync p50 ms | sync p99 ms | ack p99 ms | gateway CPU % of quota | gateway msgs/s out | Redis publishes/s | delta p99 vs baseline | verdict |
|---|---|---|---|---|---|---|---|---|
| baseline (rr) | 4 | 104 [98-182] | 266 [192-429] | 68 | 6385 | 796 | - | - |
| O1 `BATCH_MS=5` | 12 | 104 [98-171] | 157 [148-280] | 64 | 5087 | 746 | 0 | dropped: p99 not better |
| O1 `BATCH_MS=10` | 23 | 146 [103-235] | 293 [166-562] | 68 | 4750 | 718 | +42 ms | dropped |
| O1 `BATCH_MS=20` | 40 | 159 [133-181] | 250 [230-314] | 68 | 4278 | 678 | +55 ms | dropped |
| O2 compression | 7 | 309 [277-319] | 346 [342-382] | 76 | 6384 | 785 | +205 ms | dropped: p99 about 3x worse, more CPU |
| O3 hash routing | 3 | 75 [57-78] | 175 [118-253] | 59 | 6383 | 798 | -29 ms (-28 %) | **kept** |
| O1 5 ms + O3 | 7 | 60 [56-68] | 143 [133-251] | 55 | 5186 | 720 | -44 ms | dropped: no gain over O3 beyond the spread |

Reading, with the limits:
- **O3 (hash routing) is the only change that moved p99 by more than the spread** (3 runs 57, 75, 78 ms against 98, 104, 182 ms for the baseline; the ranges do not overlap). It was also the cheapest: 59 % of the gateway quota against 68 %. The reason I believe: with `balance uri` all editors of a document are on one gateway, so each update is fanned out in one process and the other gateway does no work for it (the Redis publish rate did not change, 798 against 796 per second, because every edit is still published; what drops is the work of receiving and re-broadcasting it on the other gateway). I did not measure that mechanism separately; the CPU drop and the p99 drop are what I measured. Risk: with few hot documents one gateway gets more load than the other.
- **O1 (batching) does what it says (fewer outgoing messages: 5,087, 4,750, 4,278 per second against 6,385; fewer Redis publishes) but does not lower p99**: the p50 rises by about `BATCH_MS` (4 -> 12, 23, 40 ms) and the p99 stays or gets worse. With 400 editors at 2 Hz on 50 documents there are only about 16 updates per second per document, so a 5 ms window rarely holds more than one update; the saved messages were not the bottleneck at this load. The ack p99 of the 5 ms variant (157 against 266 ms) looks better but its range overlaps the baseline (148-280 vs 192-429), and the 10 and 20 ms variants are worse.
- **O2 (compression) costs CPU and gains nothing**: the updates are 30 to 100 bytes, below any size where deflate helps, and the HAProxy byte counters show the same wire volume (0.21 MB/s out against 0.21 MB/s). p99 went from 104 to 309 ms.
- **O1 + O3**: p99 60 [56-68] against 75 [57-78] for O3 alone; the ranges overlap and the o1o3 runs started at a lower host load (30 against 49), so I cannot tell a gain from a quiet host. The decision rule asks for a gain beyond the spread, so it is dropped.
- Caveat: one 240 s step at one load, one gateway quota, 3 repetitions. A different load (for example the knee itself) could rank O1 differently; I did not test that.

## E1 with hash routing (2026-12-10, 6 runs, config `hash-routing`)

Does the flat 2 -> 4 gateway step of E1 come from round-robin routing (every gateway handles every document)? Same ladder A, same settings as E1 and its re-check, `LB_MODE=hash` (`MODE=hash PREFIX=e1h CONFIG=hash-routing scripts/e1-recheck.sh`; table from `scripts/capacity_summary.py --config hash-routing --prefix e1h --out results/capacity_hash_summary.md`; the runs are the `e1h-*` entries below). The fixed gateway was used in both rows.

| ladder A | gateways | sustained editors per run (load average at start) | median [min-max] |
|---|---|---|---|
| round robin (`baseline-fixed`, same day) | 2 | 500 (43), 400 (65), 400 (83) | 400 [400-500] |
| round robin (`baseline-fixed`) | 4 | 600 (48), 500 (48), 400 (74) | 500 [400-600] |
| hash (`hash-routing`) | 2 | 500 (45), 400 (48), 400 (59) | 400 [400-500] |
| hash (`hash-routing`) | 4 | 600 (51), 600 (52), 500 (59) | 600 [500-600] |

Reading: with hash routing the 4-gateway median is 600, 1.5x the 2-gateway 400, and no 4-gateway run is below 500; with round robin it was 1.25x (400 -> 500). The 2-gateway value is the same for both routings (400 [400-500]). The ranges overlap (hash 4 gateways 500-600 against round robin 400-600), the host load average at the start of the runs was 45 to 59 against 43 to 83, and three runs per cell cannot separate the routing from the load, so this supports "hash routing helps the 4-gateway case" only weakly. At the 4-gateway sustained step k6 used 79 % of its core (a limit close to the 85 % validity line) and all project containers 2.33 cores, so the generator and the shared cores are still part of the ceiling. The acknowledged-edit audit shows 0 missing in all six runs. The top steps of some runs were closed by HAProxy health-check evictions of overloaded gateways after the knee, as before (see the notes in the entries).

## E6 compaction value (2026-12-10, `results/compaction.json`)

Question: what does a snapshot buy a room that loads from Postgres, and what does it cost to build one? `scripts/e6-compaction.ts`, 5 repeats per length, 1 gateway at 0.4 vCPU behind HAProxy, the document is built from L single-token updates (16 characters each); "snapshot" = the same rows folded by `Store.compact` first. Median (min-max) in milliseconds, load average recorded per length in the json.

| log rows | log bytes | snapshot bytes | load from log, in process | load from snapshot, in process | end to end, log | end to end, snapshot | compaction |
|---|---|---|---|---|---|---|---|
| 0 | 0 | 0 | 1.5 | 1.4 | 5.5 | 5.6 | 3 |
| 1,000 | 35 kB | 25 kB | 12.7 | 1.7 | 28.8 | 12.7 | 31 [28-48] |
| 10,000 | 368 kB | 259 kB | 47 | 6.5 | 136 | 87 | 852 [825-1,041] |
| 50,000 | 1.85 MB | 1.30 MB | 275 | 65 | 821 | 433 | 73,603 [63,384-83,255] |

Reading: a snapshot makes loading a room 4 to 7 times cheaper in the server (50,000 rows: 275 ms against 65 ms) and about half as long for a client that connects (821 against 433 ms), and the snapshot is about 30 % smaller. The cost is on the other side: **compaction time grows much faster than the log, 852 ms for 10,000 rows and 74 s for 50,000** (5x the rows, 86x the time). During that time the exclusive advisory lock on the document blocks appends to it (DESIGN.md section 8). With the default `COMPACT_EVERY=500` a log never gets near that size, which is the reason the default works; but a document whose compaction is delayed (a lock timeout, a gateway that never closes the room) would grow into a region where compaction itself stalls the document. I did not find where the super-linear cost sits (merge in JavaScript at 0.4 vCPU, or the 50,000-element `bytea[]`/delete); I record it as a limit and as the reason to keep the 500-row trigger. Caveats from the json: the rows were inserted just before reading, so Postgres serves them from cache; one host, one client.

## Final configuration (decision, 2026-12-10)

Kept: **`LB_MODE=hash` (O3)** with `BATCH_MS=0` (batching off) and `WS_COMPRESSION` off. Dropped with numbers: O1 at 5, 10 and 20 ms, O2, and O1+O3 (E4 table above). The final configuration for the step 4 headline runs is therefore "gateway at 0.4 vCPU, consistent-hash routing, no batching, no compression, compaction every 500 committed rows". The code of O1 and O2 stays in the repository behind their flags (their tests IT9 and IT11 run in `npm test`), because the before/after numbers are produced by flipping one environment variable.

## E5 headline capacity, final configuration (2026-12-11, 24 runs)

Configuration: `LB_MODE=hash`, `BATCH_MS=0`, no compression, gateways at 0.4 vCPU, `COMPACT_EVERY=500` (decision above). In the run entries below the line "gateway flags: none (baseline)" means that no optimization flag (batching, compression) was set; the load-balancer mode of the run is the "LB hash" in the first line.
Commands: `scripts/e5.sh` (18 runs: ladders A and B, 1/2/4 gateways, 3 repetitions, ids `e5a-*` and `e5b-*`; log `logs/step4-chain.log`, `logs/e5-fill.log`), `scripts/e5-extend.sh` (3 runs, 1 gateway, ladder A with 12 steps, ids `e5x-*`), `scripts/e5-recheck-rr.sh` (3 runs, round robin, 1 gateway, ladder B, ids `e5r-*`), then `PYTHONNOUSERSITE=1 ~/miniconda3/envs/swecy/bin/python scripts/make-tables.py` (`results/summary.md`), `scripts/plot_capacity.py --config final --prefix e5 --out results/capacity_p99_final.png` and `scripts/plot_headline.py` (`results/capacity_headline.png`). Same ladders and settings as E1/E2 (ladder A 8 steps of 50 / 100 / 100 editors for 1 / 2 / 4 gateways, ladder B 7 / 8 / 8 steps of 100 / 200 / 200), so the two are comparable in shape, but not in time: E1/E2 were measured hours earlier at a host load average of 26 to 73, E5 at 29 to 58.

Sustained editors (last valid step below the knee with p99 <= 200 ms), median [min-max] of 3 runs, with the baseline (round robin, E1/E2) beside it:

| ladder | gateways | final (hash) | baseline (round robin, earlier) | sync p50 / p95 / p99 ms at the final sustained step | gateway CPU % of quota | k6 CPU % | load avg at start |
|---|---|---|---|---|---|---|---|
| A (50 documents) | 1 | 400 [350-450] (12-step ladder; the 8-step ladder ended at 400 without a knee in 3 of 3 runs) | 350 [350-400] | 10 / 117 / 166 | 87 | 48 | 38-52 |
| A | 2 | 500 [500-500] | 500 [500-500] | 5 / 54 / 97 | 66 | 60 | 29-46 |
| A | 4 | 600 [600-600] | 500 [500-500] | 17 / 83 / 130 | 51 | 76 | 42-54 |
| B (5 editors per document) | 1 | 500 [500-600] | 400 [400-400] | 20 / 122 / 165 | 95 | 45 | 45-55 |
| B | 2 | 800 [800-800] | 600 [600-600] | 4 / 92 / 149 | 72 | 55 | 29-58 |
| B | 4 | 1000 [1000-1000] | 600 [600-800] | 8 / 132 / 173 | 56 | 66 | 36-55 |
| B, control: round robin, same day as E5 (`e5r-*`) | 1 | 500 [500-500] | - | 6 / 83 / 126 | 89 | 41 | 31-42 |

Scaling per doubling (ratio of the median sustained editors; the SPEC section 12 rule asks for at least 1.3x per doubling before I write "scaled"): ladder A 1.25x (400 to 500) and 1.20x (500 to 600); ladder B 1.60x (500 to 800) and 1.25x (800 to 1000). 1 to 4 gateways: 1.50x (A) and 2.00x (B).

Reading:
- **The headline run: 4 gateways, ladder B, 1,000 editors on 200 documents, step p99 168 / 173 / 173 ms in the three runs (p50 8-9 ms, p95 121-135 ms), valid steps, 0 missing acknowledged items.** The next step (1,200 editors) gave p99 243 / 263 / 274 ms, so the knee is at 1,200 editors in all three runs. At the 1,000-editor step the gateways used 56-57 % of their quota, k6 66-67 % of its core, and all project containers 2.09-2.15 cores; gateway RSS 54-58 MiB. The server-side `collab_sync_latency_seconds` p99 was 2.3 ms at that step in all three runs (end-to-end is what I report; the difference is queueing before the server's clock starts, as in E1).
- **Hash routing helped the 2 and 4 gateway cases, the 1-gateway difference is the host.** Ladder B went from 600 / 600 (baseline, 2 / 4 gateways) to 800 / 1000, ladder A 4 gateways from 500 to 600. For one gateway, round robin and hash routing are the same thing for the gateway, and the same-day control (`e5r-*`, round robin) gave 500 [500-500], like the final configuration (500 [500-600]), while the E2 baseline gave 400 hours earlier. So +100 editors at one gateway came from the time of day (host load 31-42 in the control against 34-37 in E2) or from code that changed in step 3 (room-open fix, optimization flags that are off), not from the load balancer. The gains at 2 and 4 gateways (+200 and +400 on ladder B) are larger than that drift, but I did not run same-day round-robin controls for 2 and 4 gateways on ladder B, so the attribution to hash routing rests on E4 (p99 and CPU at a fixed load), E1 with hash routing (ladder A, same-day comparison) and this table together, not on one controlled pair.
- **Scaling is real but not 1.3x per doubling twice.** Ladder B: 1.6x then 1.25x; ladder A: 1.25x then 1.2x. Under my own rule the word "scaled" is therefore not used for the headline claim; the 1 to 4 gateway ratio (2.0x on B, 1.5x on A) is reported as a ratio.
- **The ceiling is still not a gateway's CPU quota at 4 gateways.** At the 4-gateway knee the gateways are at 56 to 63 % of their quota (ladder B), k6 at 66 to 78 % of its core and all project containers at 2.1 to 2.4 cores of the 3 shared ones. I did not run an experiment that separates the shared cores from the generator; ladder A at 4 gateways is limited by k6 above 600 editors (76 % at the sustained step, steps above are invalid), so 600 there is a lower bound.
- **One gateway ladder A, 8 steps, was ladder-limited** (no step above 200 ms up to 400 editors in 3 of 3 runs, gateway at 85-89 % of quota), so the 12-step re-run `e5x-*` gives the 1-gateway value: knee 500 / 400 / 450, sustained 450 / 350 / 400.
- **Nothing was lost:** the acknowledged-edit audit shows 0 missing in all 24 runs (and in all 82 run summaries of `results/runs/`).
- **Operational note:** `scripts/up.sh` failed twice in the first pass of `scripts/e5.sh` (for `e5a-g4-A-r3` and `e5b-g1-B-r1`; the output went to /dev/null, so the cause is not known: most likely the Docker build or `--wait` timing out at load average 40+); those two runs were made at the end by running `scripts/e5.sh` again (resumable), at load average 42 and 52, and `scripts/e5.sh` now keeps the output of `up.sh` in `logs/up-<run>.log`. The order of the three repetitions is therefore interleaved except for those two.

### d1-smoke (valid)
- ladder A, 2 gateway(s), LB rr, config `baseline`, rep 1; 2026-12-10T06:22:04Z; git 57aeecc; k6 1.4.0
- k6: 1 steps x 20 editors, 70 s per step (ramp 10 s), 4 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/1
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 31.42 / 34.83
- audit: 4 documents, 20 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 20 editors); sustained editors (p99 <= 200 ms, valid): 20
- files: `results/runs/d1-smoke.json` (raw files are gitignored: `results/raw/d1-smoke/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 20 | 2 / 6 / 17 | 8732 | 6 / 843 | 100.00 % | 17 | 5 | 4 | 0.25 | 238 | 50 | yes |

### e0-g1-q4000-s1 (INVALID: 564 websocket errors (> 0.1 % of 800 editors); 564 sockets closed before the end; only 748/800 editors ever connected)
- ladder A, 1 gateway(s), LB rr, config `calib`, rep 1; 2026-12-10T06:26:04Z; git a8c8df7; k6 1.4.0
- k6: 8 steps x 100 editors, 30 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/1
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 29.88 / 41.33
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 400 editors (p99 219 ms); sustained editors (p99 <= 200 ms, valid): 300
- files: `results/runs/e0-g1-q4000-s1.json` (raw files are gitignored: `results/raw/e0-g1-q4000-s1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 5 / 20 | 2981 | 5 / 44 | 100.00 % | 38 | 12 | 10 | 0.38 | 599 | 49 | no: only 2981 latency samples (< 5000) |
| 1 | 200 | 1 / 8 / 61 | 18102 | 5 / 98 | 100.00 % | 49 | 12 | 22 | 0.61 | 2013 | 94 | yes |
| 2 | 300 | 3 / 61 / 97 | 44815 | 70 / 1180 | 100.00 % | 73 | 32 | 40 | 0.92 | 4184 | 98 | yes |
| 3 | 400 | 20 / 109 / 219 | 83667 | 40 / 599 | 100.00 % | 91 | 39 | 65 | 1.35 | 7181 | 232 | yes |
| 4 | 500 | 201 / 418 / 497 | 133235 | 975 / 6714 | 84.62 % | 99 | 56 | 86 | 1.64 | 10831 | 491 | no: k6 CPU 86 % of its core (> 85 %); ack ratio 84.62 % (< 99.9 %) |
| 5 | 600 | 1 / 4 / 12 | 372 | 5 / 28 | 100.00 % | 22 | 5 | 5 | 0.21 | 169 | 24 | no: only 548/600 editors connected; gateways report 36 connections (< 600); only 372 latency samples (< 5000) |
| 6 | 700 | 1 / 9 / 36 | 7665 | 8 / 97 | 100.00 % | 43 | 8 | 16 | 0.49 | 1057 | 94 | no: only 648/700 editors connected; gateways report 136 connections (< 700) |
| 7 | 800 | 2 / 35 / 79 | 27036 | 8 / 149 | 100.00 % | 63 | 17 | 34 | 0.82 | 2742 | 97 | no: only 748/800 editors connected; gateways report 236 connections (< 800) |

### e0-g1-q4000-s4-A (valid)
- ladder A, 1 gateway(s), LB rr, config `calib`, rep 1; 2026-12-10T06:32:16Z; git a8c8df7; k6 1.4.0
- k6: 5 steps x 100 editors, 30 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 46.34 / 54.55
- audit: 50 documents, 500 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 300 editors (p99 266 ms); sustained editors (p99 <= 200 ms, valid): none
- files: `results/runs/e0-g1-q4000-s4-A.json` (raw files are gitignored: `results/raw/e0-g1-q4000-s4-A/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 10 / 33 | 756 | 5 / 63 | 100.00 % | 41 | 11 | 9 | 0.39 | 603 | 49 | no: only 756 latency samples (< 5000) |
| 1 | 200 | 1 / 9 / 33 | 4491 | 5 / 480 | 100.00 % | 50 | 11 | 18 | 0.57 | 1987 | 49 | no: only 4491 latency samples (< 5000) |
| 2 | 300 | 4 / 84 / 266 | 11259 | 11 / 438 | 100.00 % | 81 | 33 | 33 | 0.92 | 4195 | 465 | yes |
| 3 | 400 | 21 / 146 / 205 | 20889 | 49 / 516 | 100.00 % | 93 | 43 | 49 | 1.20 | 7184 | 240 | yes |
| 4 | 500 | 309 / 725 / 864 | 33826 | 4897 / 8989 | 100.00 % | 99 | 53 | 62 | 1.36 | 10846 | 970 | yes |

### e0-g1-q4000-s4-B (valid)
- ladder B, 1 gateway(s), LB rr, config `calib`, rep 1; 2026-12-10T06:35:03Z; git a8c8df7; k6 1.4.0
- k6: 8 steps x 100 editors, 30 s per step (ramp 10 s), 160 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 52.42 / 55.43
- audit: 160 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 500 editors (p99 309 ms); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e0-g1-q4000-s4-B.json` (raw files are gitignored: `results/raw/e0-g1-q4000-s4-B/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 14 / 42 | 3021 | 8 / 122 | 100.00 % | 45 | 12 | 11 | 0.44 | 1205 | 94 | no: only 3021 latency samples (< 5000) |
| 1 | 200 | 1 / 30 / 85 | 6018 | 8 / 245 | 100.00 % | 63 | 17 | 20 | 0.66 | 2402 | 232 | yes |
| 2 | 300 | 2 / 45 / 79 | 8997 | 10 / 1084 | 100.00 % | 71 | 20 | 28 | 0.81 | 3586 | 99 | yes |
| 3 | 400 | 3 / 83 / 112 | 11926 | 16 / 335 | 100.00 % | 84 | 27 | 36 | 0.97 | 4787 | 232 | yes |
| 4 | 500 | 39 / 243 / 309 | 15028 | 106 / 1321 | 100.00 % | 96 | 47 | 44 | 1.12 | 5994 | 244 | yes |
| 5 | 600 | 155 / 388 / 463 | 18073 | 5533 / 10782 | 100.00 % | 99 | 58 | 49 | 1.18 | 7145 | 491 | yes |
| 6 | 700 | 1928 / 4397 / 5147 | 17779 | 12578 / 16617 | 100.00 % | 90 | 54 | 52 | 1.13 | 6297 | 1000 | yes |
| 7 | 800 | 2710 / 5987 / 7975 | 22530 | 12791 / 16863 | 38.19 % | 98 | 58 | 59 | 1.26 | 6211 | 1000 | no: ack ratio 38.19 % (< 99.9 %) |

### e0-g4-q4000-s4-B (valid)
- ladder B, 4 gateway(s), LB rr, config `calib`, rep 1; 2026-12-10T06:39:43Z; git a8c8df7; k6 1.4.0
- k6: 8 steps x 200 editors, 30 s per step (ramp 10 s), 320 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 55.62 / 68.24
- audit: 320 documents, 1600 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 1000 editors (p99 353 ms); sustained editors (p99 <= 200 ms, valid): 800
- files: `results/runs/e0-g4-q4000-s4-B.json` (raw files are gitignored: `results/raw/e0-g4-q4000-s4-B/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 200 | 2 / 14 / 34 | 5959 | 9 / 88 | 100.00 % | 39 | 7 | 21 | 1.11 | 2383 | 88 | yes |
| 1 | 400 | 3 / 34 / 58 | 11861 | 9 / 89 | 100.00 % | 47 | 8 | 37 | 1.51 | 4755 | 76 | yes |
| 2 | 600 | 7 / 100 / 169 | 17866 | 26 / 255 | 100.00 % | 58 | 12 | 52 | 1.90 | 7158 | 225 | yes |
| 3 | 800 | 23 / 148 / 199 | 23642 | 42 / 396 | 100.00 % | 66 | 13 | 65 | 2.21 | 9490 | 214 | yes |
| 4 | 1000 | 74 / 269 / 353 | 29012 | 101 / 476 | 100.00 % | 75 | 12 | 75 | 2.52 | 11770 | 235 | yes |
| 5 | 1200 | 190 / 566 / 725 | 34323 | 261 / 1240 | 100.00 % | 83 | 11 | 89 | 2.85 | 13883 | 460 | no: k6 CPU 89 % of its core (> 85 %); CPU-oversubscribed (2.85 cores > 2.7) |
| 6 | 1400 | 477 / 899 / 1294 | 37326 | 552 / 1405 | 100.00 % | 83 | 9 | 88 | 2.82 | 15707 | 479 | no: k6 CPU 88 % of its core (> 85 %); CPU-oversubscribed (2.82 cores > 2.7) |
| 7 | 1600 | 633 / 1193 / 1509 | 37672 | 796 / 2486 | 100.00 % | 84 | 9 | 86 | 2.81 | 15396 | 483 | no: k6 CPU 86 % of its core (> 85 %); CPU-oversubscribed (2.81 cores > 2.7) |

### e0-g4-q3000-s4-B (INVALID: 1 sockets closed before the end; only 1599/1600 editors ever connected)
- ladder B, 4 gateway(s), LB rr, config `calib`, rep 1; 2026-12-10T06:58:30Z; git 24a78e7; k6 1.4.0
- k6: 8 steps x 200 editors, 30 s per step (ramp 10 s), 320 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 3000/10000 us CFS (0.3 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 35.69 / 47.49
- audit: 320 documents, 1600 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 600 editors (p99 397 ms); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e0-g4-q3000-s4-B.json` (raw files are gitignored: `results/raw/e0-g4-q3000-s4-B/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 200 | 1 / 15 / 35 | 5971 | 12 / 88 | 100.00 % | 42 | 12 | 18 | 0.91 | 2396 | 49 | yes |
| 1 | 400 | 2 / 44 / 86 | 11884 | 12 / 137 | 100.00 % | 64 | 20 | 36 | 1.51 | 4761 | 96 | yes |
| 2 | 600 | 20 / 198 / 397 | 17829 | 30 / 833 | 100.00 % | 84 | 34 | 53 | 2.00 | 7148 | 363 | yes |
| 3 | 800 | 86 / 293 / 404 | 23576 | 94 / 588 | 100.00 % | 92 | 40 | 66 | 2.28 | 9481 | 360 | yes |
| 4 | 1000 | 312 / 791 / 1001 | 29126 | 3219 / 8128 | 100.00 % | 96 | 47 | 77 | 2.40 | 11658 | 865 | yes |
| 5 | 1200 | 582 / 1193 / 1580 | 32320 | 25578 / 39184 | 100.00 % | 99 | 57 | 82 | 2.43 | 12700 | 966 | yes |
| 6 | 1400 | 851 / 1456 / 1704 | 29452 | 32939 / 43811 | 91.90 % | 99 | 52 | 87 | 2.47 | 12535 | 981 | no: k6 CPU 87 % of its core (> 85 %); only 1399/1400 editors connected; ack ratio 91.90 % (< 99.9 %) |
| 7 | 1600 | 4320 / 19860 / 22928 | 31779 | 14590 / 16028 | 0.37 % | 94 | 44 | 92 | 2.41 | 13738 | 1000 | no: k6 CPU 92 % of its core (> 85 %); only 1599/1600 editors connected; ack ratio 0.37 % (< 99.9 %) |

### e0-g4-q2500-s4-B (INVALID: 1055 websocket errors (> 0.1 % of 1600 editors); 1055 sockets closed before the end; only 1472/1600 editors ever connected)
- ladder B, 4 gateway(s), LB rr, config `calib`, rep 1; 2026-12-10T07:03:14Z; git 24a78e7; k6 1.4.0
- k6: 8 steps x 200 editors, 30 s per step (ramp 10 s), 320 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 2500/10000 us CFS (0.25 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 43.6 / 45.86
- audit: 320 documents, 1600 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 600 editors (p99 311 ms); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e0-g4-q2500-s4-B.json` (raw files are gitignored: `results/raw/e0-g4-q2500-s4-B/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 200 | 3 / 66 / 139 | 5969 | 11 / 200 | 100.00 % | 66 | 26 | 23 | 1.17 | 2397 | 235 | yes |
| 1 | 400 | 3 / 77 / 128 | 12009 | 14 / 217 | 100.00 % | 77 | 30 | 37 | 1.52 | 4814 | 226 | yes |
| 2 | 600 | 20 / 198 / 311 | 17752 | 23 / 625 | 100.00 % | 89 | 46 | 49 | 1.82 | 7149 | 360 | yes |
| 3 | 800 | 62 / 249 / 334 | 23712 | 67 / 599 | 100.00 % | 94 | 55 | 59 | 1.98 | 9517 | 382 | yes |
| 4 | 1000 | 258 / 712 / 961 | 28763 | 951 / 5527 | 100.00 % | 98 | 77 | 71 | 2.14 | 11717 | 736 | yes |
| 5 | 1200 | 744 / 1837 / 2610 | 32208 | 27037 / 33316 | 25.01 % | 99 | 82 | 78 | 2.15 | 12539 | 1000 | no: gateways report 900 connections (< 1200); ack ratio 25.01 % (< 99.9 %) |
| 6 | 1400 | 976 / 3749 / 4820 | 4152 | 7968 / 13839 | 87.04 % | 65 | 53 | 33 | 1.19 | 1964 | 1000 | no: only 1272/1400 editors connected; gateways report 345 connections (< 1400); only 4152 latency samples (< 5000); ack ratio 87.04 % (< 99.9 %) |
| 7 | 1600 | 64 / 370 / 500 | 8113 | 653 / 2154 | 100.00 % | 82 | 58 | 44 | 1.64 | 4336 | 454 | no: only 1472/1600 editors connected; gateways report 545 connections (< 1600) |









### e1-g1-A-r1 (valid)
- ladder A, 1 gateway(s), LB rr, config `baseline`, rep 1; 2026-12-10T07:08:55Z; git 937133a; k6 1.4.0
- k6: 8 steps x 50 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/2
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 32.6 / 36.19
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 400 editors (p99 278 ms); sustained editors (p99 <= 200 ms, valid): 350
- files: `results/runs/e1-g1-A-r1.json` (raw files are gitignored: `results/raw/e1-g1-A-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 50 | 0 / 0 / 0 | 0 | 7 / 258 | 100.00 % | 33 | 10 | 5 | 0.28 | 202 | 49 | no: only 0 latency samples (< 5000) |
| 1 | 100 | 1 / 5 / 23 | 2992 | 7 / 151 | 100.00 % | 41 | 11 | 11 | 0.41 | 597 | 93 | no: only 2992 latency samples (< 5000) |
| 2 | 150 | 1 / 18 / 42 | 8959 | 10 / 593 | 100.00 % | 52 | 18 | 15 | 0.52 | 1193 | 86 | yes |
| 3 | 200 | 1 / 16 / 44 | 18017 | 14 / 384 | 100.00 % | 55 | 15 | 21 | 0.60 | 2000 | 93 | yes |
| 4 | 250 | 1 / 42 / 100 | 29940 | 14 / 303 | 100.00 % | 68 | 23 | 30 | 0.78 | 2996 | 208 | yes |
| 5 | 300 | 2 / 57 / 103 | 44857 | 60 / 631 | 100.00 % | 74 | 29 | 35 | 0.87 | 4188 | 236 | yes |
| 6 | 350 | 4 / 98 / 136 | 62902 | 52 / 593 | 100.00 % | 84 | 39 | 44 | 1.04 | 5592 | 242 | yes |
| 7 | 400 | 32 / 191 / 278 | 83735 | 139 / 1217 | 100.00 % | 93 | 53 | 52 | 1.19 | 7174 | 466 | yes |

### e1-g1-A-r2 (valid)
- ladder A, 1 gateway(s), LB rr, config `baseline`, rep 2; 2026-12-10T08:12:42Z; git 937133a; k6 1.4.0
- k6: 8 steps x 50 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/2
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 35.63 / 34.57
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e1-g1-A-r2.json` (raw files are gitignored: `results/raw/e1-g1-A-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 50 | 0 / 0 / 0 | 0 | 7 / 163 | 100.00 % | 29 | 9 | 5 | 0.25 | 198 | 48 | no: only 0 latency samples (< 5000) |
| 1 | 100 | 1 / 3 / 15 | 2997 | 8 / 189 | 100.00 % | 32 | 8 | 9 | 0.33 | 597 | 47 | no: only 2997 latency samples (< 5000) |
| 2 | 150 | 1 / 11 / 34 | 8968 | 18 / 1773 | 100.00 % | 44 | 14 | 14 | 0.45 | 1197 | 95 | yes |
| 3 | 200 | 1 / 12 / 35 | 18037 | 11 / 286 | 100.00 % | 53 | 14 | 20 | 0.58 | 2001 | 49 | yes |
| 4 | 250 | 1 / 27 / 59 | 29989 | 7 / 152 | 100.00 % | 66 | 20 | 27 | 0.76 | 2996 | 97 | yes |
| 5 | 300 | 2 / 41 / 67 | 45071 | 12 / 531 | 100.00 % | 75 | 25 | 35 | 0.90 | 4204 | 93 | yes |
| 6 | 350 | 1 / 56 / 118 | 62890 | 22 / 478 | 100.00 % | 72 | 24 | 39 | 0.93 | 5584 | 236 | yes |
| 7 | 400 | 5 / 95 / 142 | 83735 | 54 / 1058 | 100.00 % | 85 | 40 | 49 | 1.12 | 7179 | 242 | yes |

### e1-g1-A-r3 (valid)
- ladder A, 1 gateway(s), LB rr, config `baseline`, rep 3; 2026-12-10T08:24:33Z; git 937133a; k6 1.4.0
- k6: 8 steps x 50 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/2
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 30.22 / 37.84
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 400 editors (p99 243 ms); sustained editors (p99 <= 200 ms, valid): 350
- files: `results/runs/e1-g1-A-r3.json` (raw files are gitignored: `results/raw/e1-g1-A-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 50 | 0 / 0 / 0 | 0 | 7 / 275 | 100.00 % | 26 | 8 | 4 | 0.23 | 200 | 47 | no: only 0 latency samples (< 5000) |
| 1 | 100 | 1 / 4 / 17 | 3005 | 9 / 416 | 100.00 % | 32 | 8 | 9 | 0.33 | 601 | 48 | no: only 3005 latency samples (< 5000) |
| 2 | 150 | 1 / 11 / 30 | 8957 | 15 / 311 | 100.00 % | 46 | 13 | 14 | 0.47 | 1196 | 86 | yes |
| 3 | 200 | 1 / 9 / 24 | 18009 | 17 / 449 | 100.00 % | 51 | 14 | 20 | 0.56 | 2001 | 86 | yes |
| 4 | 250 | 1 / 27 / 49 | 29890 | 16 / 612 | 100.00 % | 62 | 18 | 27 | 0.71 | 2983 | 50 | yes |
| 5 | 300 | 1 / 57 / 98 | 44864 | 24 / 544 | 100.00 % | 70 | 24 | 33 | 0.84 | 4187 | 229 | yes |
| 6 | 350 | 2 / 64 / 116 | 63057 | 36 / 691 | 100.00 % | 76 | 27 | 42 | 0.98 | 5591 | 229 | yes |
| 7 | 400 | 15 / 136 / 243 | 84038 | 91 / 711 | 100.00 % | 90 | 46 | 51 | 1.17 | 7206 | 433 | yes |

### e2-g1-B-r1 (valid)
- ladder B, 1 gateway(s), LB rr, config `baseline`, rep 1; 2026-12-10T07:15:15Z; git 937133a; k6 1.4.0
- k6: 7 steps x 100 editors, 45 s per step (ramp 10 s), 140 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/2
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 34.03 / 26.92
- audit: 140 documents, 700 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 500 editors (p99 243 ms); sustained editors (p99 <= 200 ms, valid): 400
- note: after the knee only: 2 websocket errors (> 0.1 % of 700 editors); 2 sockets closed before the end; only 698/700 editors ever connected (an overloaded gateway was marked down by the load balancer health check; the steps below the knee are unaffected)
- files: `results/runs/e2-g1-B-r1.json` (raw files are gitignored: `results/raw/e2-g1-B-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 10 / 40 | 12088 | 10 / 410 | 100.00 % | 45 | 14 | 13 | 0.46 | 1210 | 86 | yes |
| 1 | 200 | 1 / 17 / 53 | 24000 | 9 / 295 | 100.00 % | 59 | 15 | 22 | 0.66 | 2399 | 97 | yes |
| 2 | 300 | 1 / 52 / 94 | 35860 | 12 / 747 | 100.00 % | 71 | 23 | 31 | 0.83 | 3589 | 208 | yes |
| 3 | 400 | 1 / 66 / 142 | 48003 | 125 / 1010 | 100.00 % | 76 | 28 | 35 | 0.89 | 4801 | 240 | yes |
| 4 | 500 | 23 / 154 / 243 | 59942 | 72 / 518 | 100.00 % | 94 | 56 | 46 | 1.11 | 5999 | 430 | yes |
| 5 | 600 | 148 / 338 / 457 | 71715 | 5350 / 16281 | 100.00 % | 98 | 80 | 52 | 1.19 | 7175 | 491 | yes |
| 6 | 700 | 1524 / 4883 / 6408 | 87371 | 11307 / 17417 | 83.29 % | 96 | 76 | 59 | 1.24 | 7899 | 1000 | no: only 698/700 editors connected; ack ratio 83.29 % (< 99.9 %) |

### e2-g1-B-r2 (valid)
- ladder B, 1 gateway(s), LB rr, config `baseline`, rep 2; 2026-12-10T08:19:00Z; git 937133a; k6 1.4.0
- k6: 7 steps x 100 editors, 45 s per step (ramp 10 s), 140 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/2
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 33.81 / 29.36
- audit: 140 documents, 700 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 500 editors (p99 202 ms); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e2-g1-B-r2.json` (raw files are gitignored: `results/raw/e2-g1-B-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 6 / 20 | 11938 | 10 / 657 | 100.00 % | 40 | 10 | 12 | 0.41 | 1196 | 86 | yes |
| 1 | 200 | 1 / 13 / 38 | 24036 | 9 / 187 | 100.00 % | 54 | 14 | 21 | 0.61 | 2405 | 49 | yes |
| 2 | 300 | 1 / 35 / 80 | 35840 | 10 / 380 | 100.00 % | 65 | 20 | 28 | 0.76 | 3586 | 208 | yes |
| 3 | 400 | 2 / 66 / 121 | 47826 | 37 / 714 | 100.00 % | 80 | 30 | 37 | 0.94 | 4787 | 229 | yes |
| 4 | 500 | 9 / 114 / 202 | 59713 | 42 / 559 | 100.00 % | 90 | 46 | 44 | 1.08 | 5983 | 433 | yes |
| 5 | 600 | 115 / 311 / 461 | 70827 | 3199 / 16172 | 100.00 % | 99 | 76 | 52 | 1.20 | 7156 | 484 | yes |
| 6 | 700 | 915 / 2751 / 3350 | 82103 | 10661 / 15505 | 98.72 % | 97 | 72 | 59 | 1.26 | 8507 | 1000 | no: ack ratio 98.72 % (< 99.9 %) |

### e2-g1-B-r3 (valid)
- ladder B, 1 gateway(s), LB rr, config `baseline`, rep 3; 2026-12-10T08:30:53Z; git 937133a; k6 1.4.0
- k6: 7 steps x 100 editors, 45 s per step (ramp 10 s), 140 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/2
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 37.34 / 32.6
- audit: 140 documents, 700 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 500 editors (p99 201 ms); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e2-g1-B-r3.json` (raw files are gitignored: `results/raw/e2-g1-B-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 7 / 22 | 11956 | 17 / 288 | 100.00 % | 39 | 11 | 12 | 0.41 | 1198 | 86 | yes |
| 1 | 200 | 1 / 10 / 28 | 23839 | 11 / 274 | 100.00 % | 55 | 12 | 21 | 0.62 | 2384 | 49 | yes |
| 2 | 300 | 1 / 22 / 50 | 35879 | 11 / 514 | 100.00 % | 65 | 17 | 29 | 0.77 | 3592 | 95 | yes |
| 3 | 400 | 1 / 53 / 123 | 47879 | 13 / 242 | 100.00 % | 79 | 29 | 36 | 0.95 | 4782 | 229 | yes |
| 4 | 500 | 15 / 130 / 201 | 59960 | 44 / 575 | 100.00 % | 93 | 50 | 45 | 1.12 | 5989 | 243 | yes |
| 5 | 600 | 43 / 141 / 185 | 71758 | 124 / 758 | 100.00 % | 96 | 70 | 49 | 1.18 | 7169 | 246 | yes |
| 6 | 700 | 196 / 3285 / 5353 | 72967 | 12760 / 15844 | 59.94 % | 89 | 70 | 52 | 1.14 | 6721 | 493 | no: ack ratio 59.94 % (< 99.9 %) |

### e1-g2-A-r1 (valid)
- ladder A, 2 gateway(s), LB rr, config `baseline`, rep 1; 2026-12-10T07:21:02Z; git 937133a; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 25.77 / 27.37
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 600 editors (p99 258 ms); sustained editors (p99 <= 200 ms, valid): 500
- note: after the knee only: 400 websocket errors (> 0.1 % of 800 editors); 400 sockets closed before the end; only 775/800 editors ever connected (an overloaded gateway was marked down by the load balancer health check; the steps below the knee are unaffected)
- files: `results/runs/e1-g2-A-r1.json` (raw files are gitignored: `results/raw/e1-g2-A-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 5 / 16 | 1491 | 12 / 790 | 100.00 % | 26 | 8 | 8 | 0.40 | 594 | 47 | no: only 1491 latency samples (< 5000) |
| 1 | 200 | 1 / 7 / 23 | 8264 | 36 / 833 | 100.00 % | 36 | 9 | 17 | 0.61 | 1901 | 72 | yes |
| 2 | 300 | 1 / 29 / 90 | 21264 | 31 / 410 | 100.00 % | 51 | 15 | 28 | 0.93 | 4022 | 222 | yes |
| 3 | 400 | 2 / 39 / 81 | 39896 | 66 / 622 | 100.00 % | 61 | 19 | 41 | 1.20 | 6912 | 91 | yes |
| 4 | 500 | 10 / 109 / 171 | 64870 | 46 / 594 | 100.00 % | 78 | 28 | 59 | 1.64 | 10647 | 233 | yes |
| 5 | 600 | 45 / 188 / 258 | 95297 | 203 / 997 | 100.00 % | 87 | 42 | 72 | 1.93 | 15123 | 245 | yes |
| 6 | 700 | 258 / 614 / 790 | 131710 | 2204 / 21906 | 84.77 % | 97 | 64 | 87 | 2.25 | 20259 | 493 | no: k6 CPU 87 % of its core (> 85 %); ack ratio 84.77 % (< 99.9 %) |
| 7 | 800 | 130 / 1422 / 2340 | 61618 | 5528 / 12951 | 88.49 % | 75 | 47 | 59 | 1.56 | 8236 | 475 | no: only 775/800 editors connected; gateways report 400 connections (< 800); ack ratio 88.49 % (< 99.9 %) |

### e1-g2-A-r2 (valid)
- ladder A, 2 gateway(s), LB rr, config `baseline`, rep 2; 2026-12-10T07:59:46Z; git 937133a; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 36.3 / 32.28
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 600 editors (p99 226 ms); sustained editors (p99 <= 200 ms, valid): 500
- files: `results/runs/e1-g2-A-r2.json` (raw files are gitignored: `results/raw/e1-g2-A-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 6 / 18 | 1445 | 8 / 189 | 100.00 % | 30 | 9 | 9 | 0.46 | 588 | 72 | no: only 1445 latency samples (< 5000) |
| 1 | 200 | 1 / 9 / 27 | 8560 | 16 / 324 | 100.00 % | 39 | 9 | 18 | 0.69 | 1940 | 48 | yes |
| 2 | 300 | 1 / 21 / 49 | 21622 | 20 / 685 | 100.00 % | 47 | 13 | 27 | 0.88 | 4077 | 93 | yes |
| 3 | 400 | 2 / 45 / 79 | 40744 | 29 / 400 | 100.00 % | 62 | 18 | 44 | 1.26 | 7036 | 97 | yes |
| 4 | 500 | 4 / 77 / 135 | 65928 | 79 / 961 | 100.00 % | 71 | 23 | 56 | 1.53 | 10793 | 208 | yes |
| 5 | 600 | 33 / 162 / 226 | 96234 | 130 / 849 | 100.00 % | 86 | 38 | 73 | 1.94 | 15247 | 238 | yes |
| 6 | 700 | 217 / 529 / 663 | 132839 | 7043 / 28872 | 100.00 % | 97 | 53 | 87 | 2.24 | 20520 | 730 | no: k6 CPU 87 % of its core (> 85 %) |
| 7 | 800 | 2052 / 9413 / 12083 | 138005 | 24421 / 28769 | 36.36 % | 89 | 47 | 87 | 2.03 | 20762 | 1000 | no: k6 CPU 87 % of its core (> 85 %); ack ratio 36.36 % (< 99.9 %) |

### e1-g2-A-r3 (valid)
- ladder A, 2 gateway(s), LB rr, config `baseline`, rep 3; 2026-12-10T08:36:46Z; git 937133a; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 29.89 / 37
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 600 editors (p99 283 ms); sustained editors (p99 <= 200 ms, valid): 500
- note: after the knee only: 4 websocket errors (> 0.1 % of 800 editors); 4 sockets closed before the end; only 796/800 editors ever connected (an overloaded gateway was marked down by the load balancer health check; the steps below the knee are unaffected)
- files: `results/runs/e1-g2-A-r3.json` (raw files are gitignored: `results/raw/e1-g2-A-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 6 / 15 | 1481 | 11 / 197 | 100.00 % | 32 | 8 | 10 | 0.50 | 596 | 47 | no: only 1481 latency samples (< 5000) |
| 1 | 200 | 1 / 7 / 20 | 8949 | 27 / 641 | 100.00 % | 37 | 9 | 17 | 0.65 | 1994 | 36 | yes |
| 2 | 300 | 1 / 26 / 61 | 22412 | 10 / 239 | 100.00 % | 56 | 15 | 31 | 1.06 | 4193 | 208 | yes |
| 3 | 400 | 3 / 60 / 115 | 41819 | 22 / 325 | 100.00 % | 69 | 21 | 48 | 1.40 | 7174 | 166 | yes |
| 4 | 500 | 10 / 101 / 191 | 67097 | 60 / 430 | 100.00 % | 76 | 27 | 61 | 1.67 | 10938 | 234 | yes |
| 5 | 600 | 50 / 204 / 283 | 98576 | 181 / 1095 | 100.00 % | 89 | 42 | 77 | 2.04 | 15523 | 245 | yes |
| 6 | 700 | 365 / 809 / 1035 | 132388 | 23468 / 29952 | 100.00 % | 99 | 67 | 94 | 2.37 | 20571 | 935 | no: k6 CPU 94 % of its core (> 85 %) |
| 7 | 800 | 3681 / 9797 / 12725 | 148976 | 23538 / 27458 | 31.29 % | 90 | 53 | 89 | 2.09 | 14078 | 1000 | no: k6 CPU 89 % of its core (> 85 %); only 796/800 editors connected; gateways report 398 connections (< 800); ack ratio 31.29 % (< 99.9 %) |

### e2-g2-B-r1 (valid)
- ladder B, 2 gateway(s), LB rr, config `baseline`, rep 1; 2026-12-10T07:27:19Z; git 937133a; k6 1.4.0
- k6: 8 steps x 200 editors, 45 s per step (ramp 10 s), 320 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 26.46 / 29.07
- audit: 320 documents, 1600 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 800 editors (p99 231 ms); sustained editors (p99 <= 200 ms, valid): 600
- files: `results/runs/e2-g2-B-r1.json` (raw files are gitignored: `results/raw/e2-g2-B-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 200 | 1 / 9 / 27 | 11941 | 31 / 725 | 100.00 % | 38 | 9 | 18 | 0.65 | 2390 | 49 | yes |
| 1 | 400 | 1 / 49 / 105 | 23800 | 29 / 472 | 100.00 % | 59 | 20 | 32 | 1.06 | 4776 | 208 | yes |
| 2 | 600 | 3 / 70 / 121 | 35599 | 20 / 334 | 100.00 % | 74 | 27 | 45 | 1.41 | 7138 | 208 | yes |
| 3 | 800 | 35 / 170 / 231 | 47107 | 105 / 1255 | 100.00 % | 88 | 47 | 57 | 1.68 | 9487 | 245 | yes |
| 4 | 1000 | 110 / 268 / 354 | 57957 | 265 / 2407 | 100.00 % | 95 | 67 | 68 | 1.89 | 11728 | 365 | yes |
| 5 | 1200 | 703 / 3316 / 4747 | 65549 | 15576 / 19292 | 100.00 % | 96 | 76 | 81 | 2.00 | 13327 | 1000 | yes |
| 6 | 1400 | 2283 / 6028 / 7562 | 72492 | 14209 / 20706 | 100.00 % | 96 | 71 | 84 | 2.03 | 14786 | 1000 | no: gateways report 700 connections (< 1400) |
| 7 | 1600 | 4318 / 9818 / 14261 | 78092 | 15217 / 24755 | 65.20 % | 87 | 64 | 83 | 1.94 | 12462 | 1000 | no: ack ratio 65.20 % (< 99.9 %) |

### e2-g2-B-r2 (valid)
- ladder B, 2 gateway(s), LB rr, config `baseline`, rep 2; 2026-12-10T08:06:08Z; git 937133a; k6 1.4.0
- k6: 8 steps x 200 editors, 45 s per step (ramp 10 s), 320 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 31.85 / 36.65
- audit: 320 documents, 1600 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 800 editors (p99 279 ms); sustained editors (p99 <= 200 ms, valid): 600
- note: after the knee only: 19 websocket errors (> 0.1 % of 1600 editors); 19 sockets closed before the end (an overloaded gateway was marked down by the load balancer health check; the steps below the knee are unaffected)
- files: `results/runs/e2-g2-B-r2.json` (raw files are gitignored: `results/raw/e2-g2-B-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 200 | 1 / 11 / 30 | 11053 | 30 / 627 | 100.00 % | 41 | 10 | 18 | 0.68 | 2274 | 72 | yes |
| 1 | 400 | 1 / 40 / 80 | 22756 | 31 / 783 | 100.00 % | 60 | 19 | 32 | 1.06 | 4633 | 97 | yes |
| 2 | 600 | 4 / 91 / 139 | 34701 | 63 / 440 | 100.00 % | 75 | 27 | 45 | 1.37 | 7021 | 222 | yes |
| 3 | 800 | 36 / 189 / 279 | 46338 | 89 / 581 | 100.00 % | 88 | 41 | 57 | 1.66 | 9354 | 244 | yes |
| 4 | 1000 | 101 / 264 / 345 | 58480 | 345 / 3638 | 100.00 % | 94 | 61 | 65 | 1.83 | 11699 | 247 | yes |
| 5 | 1200 | 537 / 5017 / 7077 | 62208 | 15046 / 21733 | 100.00 % | 95 | 65 | 76 | 1.93 | 11566 | 1000 | yes |
| 6 | 1400 | 2640 / 6070 / 7344 | 79089 | 14278 / 19428 | 100.00 % | 97 | 62 | 84 | 2.02 | 15792 | 1000 | yes |
| 7 | 1600 | 3850 / 10276 / 12723 | 77467 | 15005 / 23695 | 62.14 % | 96 | 60 | 86 | 2.03 | 14597 | 1000 | no: k6 CPU 86 % of its core (> 85 %); gateways report 800 connections (< 1600); ack ratio 62.14 % (< 99.9 %) |

### e2-g2-B-r3 (valid)
- ladder B, 2 gateway(s), LB rr, config `baseline`, rep 3; 2026-12-10T08:43:09Z; git 937133a; k6 1.4.0
- k6: 8 steps x 200 editors, 45 s per step (ramp 10 s), 320 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 37.25 / 33.77
- audit: 320 documents, 1600 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 800 editors (p99 326 ms); sustained editors (p99 <= 200 ms, valid): 600
- files: `results/runs/e2-g2-B-r3.json` (raw files are gitignored: `results/raw/e2-g2-B-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 200 | 1 / 11 / 34 | 11785 | 57 / 640 | 100.00 % | 39 | 10 | 18 | 0.66 | 2370 | 91 | yes |
| 1 | 400 | 1 / 35 / 64 | 23841 | 26 / 279 | 100.00 % | 59 | 17 | 33 | 1.07 | 4791 | 94 | yes |
| 2 | 600 | 4 / 98 / 173 | 35188 | 28 / 289 | 100.00 % | 76 | 27 | 46 | 1.42 | 7098 | 234 | yes |
| 3 | 800 | 47 / 217 / 326 | 47039 | 97 / 707 | 100.00 % | 91 | 45 | 60 | 1.75 | 9456 | 245 | yes |
| 4 | 1000 | 145 / 398 / 536 | 58111 | 433 / 19735 | 100.00 % | 96 | 59 | 69 | 1.88 | 11742 | 455 | yes |
| 5 | 1200 | 793 / 4577 / 6487 | 58775 | 16772 / 25928 | 100.00 % | 90 | 53 | 74 | 1.85 | 12272 | 1000 | yes |
| 6 | 1400 | 4576 / 18695 / 24639 | 73281 | 15557 / 23358 | 100.00 % | 90 | 51 | 84 | 1.93 | 15352 | 1000 | no: gateways report 700 connections (< 1400) |
| 7 | 1600 | 4685 / 9534 / 12136 | 83956 | 14417 / 20772 | 63.08 % | 96 | 56 | 87 | 2.04 | 16054 | 1000 | no: k6 CPU 87 % of its core (> 85 %); gateways report 800 connections (< 1600); ack ratio 63.08 % (< 99.9 %) |

### e1-g4-A-r1 (valid)
- ladder A, 4 gateway(s), LB rr, config `baseline`, rep 1; 2026-12-10T07:34:06Z; git 937133a; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 28.79 / 33.49
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 600 editors (p99 206 ms); sustained editors (p99 <= 200 ms, valid): 500
- files: `results/runs/e1-g4-A-r1.json` (raw files are gitignored: `results/raw/e1-g4-A-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 5 / 15 | 1499 | 8 / 359 | 100.00 % | 22 | 6 | 8 | 0.57 | 598 | 50 | no: only 1499 latency samples (< 5000) |
| 1 | 200 | 1 / 6 / 18 | 8878 | 42 / 318 | 100.00 % | 26 | 7 | 16 | 0.74 | 1978 | 43 | yes |
| 2 | 300 | 1 / 19 / 48 | 21883 | 25 / 1954 | 100.00 % | 37 | 10 | 28 | 1.13 | 4110 | 99 | yes |
| 3 | 400 | 2 / 43 / 99 | 41216 | 20 / 439 | 100.00 % | 50 | 13 | 45 | 1.63 | 7090 | 216 | yes |
| 4 | 500 | 9 / 82 / 143 | 65919 | 28 / 506 | 100.00 % | 62 | 14 | 62 | 2.12 | 10787 | 208 | yes |
| 5 | 600 | 29 / 133 / 206 | 96704 | 116 / 5863 | 100.00 % | 68 | 18 | 75 | 2.40 | 15281 | 222 | yes |
| 6 | 700 | 86 / 266 / 404 | 133420 | 130 / 752 | 100.00 % | 78 | 14 | 88 | 2.81 | 20559 | 243 | no: k6 CPU 88 % of its core (> 85 %); CPU-oversubscribed (2.81 cores > 2.7) |
| 7 | 800 | 258 / 633 / 911 | 173235 | 967 / 4496 | 100.00 % | 85 | 11 | 95 | 2.95 | 26489 | 735 | no: k6 CPU 95 % of its core (> 85 %); CPU-oversubscribed (2.95 cores > 2.7) |

### e1-g4-A-r2 (valid)
- ladder A, 4 gateway(s), LB rr, config `baseline`, rep 2; 2026-12-10T07:46:45Z; git 937133a; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 35.85 / 39.33
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 600 editors (p99 328 ms); sustained editors (p99 <= 200 ms, valid): 500
- files: `results/runs/e1-g4-A-r2.json` (raw files are gitignored: `results/raw/e1-g4-A-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 5 / 16 | 1507 | 8 / 340 | 100.00 % | 20 | 5 | 8 | 0.53 | 603 | 47 | no: only 1507 latency samples (< 5000) |
| 1 | 200 | 1 / 7 / 21 | 8927 | 13 / 242 | 100.00 % | 26 | 6 | 16 | 0.79 | 1988 | 48 | yes |
| 2 | 300 | 2 / 17 / 50 | 22328 | 12 / 477 | 100.00 % | 40 | 10 | 29 | 1.23 | 4179 | 99 | yes |
| 3 | 400 | 2 / 49 / 116 | 41443 | 14 / 1306 | 100.00 % | 51 | 14 | 45 | 1.68 | 7129 | 244 | yes |
| 4 | 500 | 11 / 88 / 154 | 66390 | 39 / 450 | 100.00 % | 65 | 17 | 65 | 2.21 | 10847 | 216 | yes |
| 5 | 600 | 55 / 221 / 328 | 96574 | 116 / 750 | 100.00 % | 76 | 17 | 80 | 2.64 | 15272 | 240 | yes |
| 6 | 700 | 217 / 482 / 626 | 131330 | 677 / 2799 | 100.00 % | 85 | 13 | 89 | 2.89 | 20391 | 446 | no: k6 CPU 89 % of its core (> 85 %); CPU-oversubscribed (2.89 cores > 2.7) |
| 7 | 800 | 776 / 2236 / 2994 | 156337 | 8133 / 19755 | 63.64 % | 90 | 13 | 90 | 2.94 | 23136 | 960 | no: k6 CPU 90 % of its core (> 85 %); CPU-oversubscribed (2.94 cores > 2.7); gateways report 600 connections (< 800); ack ratio 63.64 % (< 99.9 %) |

### e1-g4-A-r3 (valid)
- ladder A, 4 gateway(s), LB rr, config `baseline`, rep 3; 2026-12-10T08:49:53Z; git 937133a; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 30.01 / 76.78
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 600 editors (p99 219 ms); sustained editors (p99 <= 200 ms, valid): 500
- files: `results/runs/e1-g4-A-r3.json` (raw files are gitignored: `results/raw/e1-g4-A-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 2 / 6 / 15 | 1406 | 6 / 280 | 100.00 % | 22 | 5 | 8 | 0.57 | 587 | 49 | no: only 1406 latency samples (< 5000) |
| 1 | 200 | 1 / 7 / 19 | 8810 | 7 / 332 | 100.00 % | 28 | 4 | 17 | 0.84 | 1974 | 45 | yes |
| 2 | 300 | 2 / 16 / 36 | 22219 | 15 / 367 | 100.00 % | 39 | 7 | 29 | 1.20 | 4160 | 50 | yes |
| 3 | 400 | 4 / 45 / 85 | 41364 | 71 / 880 | 100.00 % | 47 | 9 | 44 | 1.54 | 7114 | 96 | yes |
| 4 | 500 | 9 / 75 / 130 | 66418 | 45 / 265 | 100.00 % | 57 | 12 | 60 | 1.97 | 10863 | 217 | yes |
| 5 | 600 | 43 / 160 / 219 | 96920 | 125 / 2265 | 100.00 % | 68 | 14 | 74 | 2.40 | 15309 | 216 | yes |
| 6 | 700 | 107 / 323 / 438 | 132761 | 216 / 1255 | 100.00 % | 75 | 12 | 81 | 2.64 | 20377 | 249 | yes |
| 7 | 800 | 416 / 941 / 1440 | 166832 | 4462 / 14157 | 100.00 % | 84 | 9 | 88 | 2.82 | 26065 | 827 | no: k6 CPU 88 % of its core (> 85 %); CPU-oversubscribed (2.82 cores > 2.7) |

### e2-g4-B-r1 (valid)
- ladder B, 4 gateway(s), LB rr, config `baseline`, rep 1; 2026-12-10T07:40:24Z; git 937133a; k6 1.4.0
- k6: 8 steps x 200 editors, 45 s per step (ramp 10 s), 320 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 33.05 / 36.88
- audit: 320 documents, 1600 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 1000 editors (p99 394 ms); sustained editors (p99 <= 200 ms, valid): 800
- files: `results/runs/e2-g4-B-r1.json` (raw files are gitignored: `results/raw/e2-g4-B-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 200 | 1 / 7 / 21 | 11476 | 12 / 571 | 100.00 % | 33 | 7 | 18 | 0.93 | 2328 | 48 | yes |
| 1 | 400 | 2 / 21 / 47 | 23492 | 15 / 1816 | 100.00 % | 46 | 11 | 32 | 1.38 | 4730 | 99 | yes |
| 2 | 600 | 4 / 77 / 144 | 35459 | 19 / 615 | 100.00 % | 61 | 16 | 48 | 1.90 | 7125 | 222 | yes |
| 3 | 800 | 12 / 124 / 187 | 46784 | 26 / 478 | 100.00 % | 69 | 19 | 60 | 2.21 | 9447 | 217 | yes |
| 4 | 1000 | 71 / 281 / 394 | 58504 | 101 / 622 | 100.00 % | 80 | 19 | 74 | 2.60 | 11726 | 249 | yes |
| 5 | 1200 | 125 / 351 / 457 | 69983 | 172 / 631 | 100.00 % | 85 | 20 | 80 | 2.76 | 14050 | 250 | no: CPU-oversubscribed (2.76 cores > 2.7) |
| 6 | 1400 | 212 / 558 / 728 | 79852 | 660 / 3049 | 100.00 % | 86 | 18 | 85 | 2.82 | 15987 | 410 | no: k6 CPU 85 % of its core (> 85 %); CPU-oversubscribed (2.82 cores > 2.7) |
| 7 | 1600 | 380 / 745 / 928 | 89011 | 927 / 4261 | 100.00 % | 89 | 17 | 88 | 2.91 | 17763 | 474 | no: k6 CPU 88 % of its core (> 85 %); CPU-oversubscribed (2.91 cores > 2.7) |

### e2-g4-B-r2 (valid)
- ladder B, 4 gateway(s), LB rr, config `baseline`, rep 2; 2026-12-10T07:53:07Z; git 937133a; k6 1.4.0
- k6: 8 steps x 200 editors, 45 s per step (ramp 10 s), 320 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 37.84 / 37.76
- audit: 320 documents, 1600 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 800 editors (p99 253 ms); sustained editors (p99 <= 200 ms, valid): 600
- files: `results/runs/e2-g4-B-r2.json` (raw files are gitignored: `results/raw/e2-g4-B-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 200 | 1 / 10 / 30 | 11898 | 21 / 605 | 100.00 % | 34 | 9 | 18 | 0.95 | 2387 | 81 | yes |
| 1 | 400 | 2 / 30 / 62 | 23479 | 17 / 434 | 100.00 % | 49 | 14 | 34 | 1.46 | 4739 | 166 | yes |
| 2 | 600 | 4 / 80 / 129 | 34746 | 87 / 686 | 100.00 % | 59 | 17 | 47 | 1.79 | 7015 | 208 | yes |
| 3 | 800 | 28 / 181 / 253 | 45988 | 70 / 668 | 100.00 % | 73 | 21 | 63 | 2.29 | 9326 | 240 | yes |
| 4 | 1000 | 60 / 261 / 358 | 56629 | 363 / 3254 | 100.00 % | 75 | 22 | 69 | 2.39 | 11534 | 249 | yes |
| 5 | 1200 | 167 / 439 / 580 | 66575 | 320 / 1238 | 100.00 % | 86 | 22 | 80 | 2.75 | 13653 | 432 | no: CPU-oversubscribed (2.75 cores > 2.7) |
| 6 | 1400 | 515 / 992 / 1303 | 73020 | 5690 / 16367 | 100.00 % | 91 | 20 | 90 | 2.91 | 14958 | 927 | no: k6 CPU 90 % of its core (> 85 %); CPU-oversubscribed (2.91 cores > 2.7) |
| 7 | 1600 | 670 / 1235 / 1520 | 73699 | 11089 / 16742 | 90.66 % | 90 | 19 | 92 | 2.90 | 15277 | 937 | no: k6 CPU 92 % of its core (> 85 %); CPU-oversubscribed (2.90 cores > 2.7); ack ratio 90.66 % (< 99.9 %) |

### e2-g4-B-r3 (valid)
- ladder B, 4 gateway(s), LB rr, config `baseline`, rep 3; 2026-12-10T08:56:18Z; git 937133a; k6 1.4.0
- k6: 8 steps x 200 editors, 45 s per step (ramp 10 s), 320 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 72.99 / 76.14
- audit: 320 documents, 1600 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 800 editors (p99 341 ms); sustained editors (p99 <= 200 ms, valid): 600
- files: `results/runs/e2-g4-B-r3.json` (raw files are gitignored: `results/raw/e2-g4-B-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 200 | 2 / 9 / 24 | 11621 | 30 / 866 | 100.00 % | 32 | 7 | 17 | 0.88 | 2346 | 50 | yes |
| 1 | 400 | 2 / 25 / 48 | 23152 | 36 / 704 | 100.00 % | 42 | 9 | 30 | 1.25 | 4682 | 72 | yes |
| 2 | 600 | 5 / 76 / 127 | 34944 | 43 / 806 | 100.00 % | 57 | 13 | 47 | 1.77 | 7050 | 166 | yes |
| 3 | 800 | 27 / 200 / 341 | 46691 | 153 / 1059 | 100.00 % | 67 | 17 | 60 | 2.11 | 9373 | 249 | yes |
| 4 | 1000 | 69 / 255 / 353 | 57830 | 150 / 909 | 100.00 % | 76 | 16 | 72 | 2.45 | 11688 | 240 | yes |
| 5 | 1200 | 224 / 635 / 844 | 65940 | 386 / 2082 | 100.00 % | 86 | 19 | 78 | 2.73 | 13408 | 446 | no: CPU-oversubscribed (2.73 cores > 2.7) |
| 6 | 1400 | 381 / 853 / 1130 | 73359 | 1386 / 10020 | 100.00 % | 90 | 18 | 85 | 2.85 | 15155 | 733 | no: CPU-oversubscribed (2.85 cores > 2.7) |
| 7 | 1600 | 630 / 1243 / 1715 | 76089 | 7656 / 15280 | 94.93 % | 91 | 15 | 92 | 2.91 | 15746 | 998 | no: k6 CPU 92 % of its core (> 85 %); CPU-oversubscribed (2.91 cores > 2.7); ack ratio 94.93 % (< 99.9 %) |

### e1f-g2-A-r1 (valid)
- ladder A, 2 gateway(s), LB rr, config `baseline-fixed`, rep 1; 2026-12-10T13:20:39Z; git ec5a247; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 42.68 / 50.06
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 600 editors (p99 256 ms); sustained editors (p99 <= 200 ms, valid): 500
- files: `results/runs/e1f-g2-A-r1.json` (raw files are gitignored: `results/raw/e1f-g2-A-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 5 / 15 | 1502 | 9 / 114 | 100.00 % | 28 | 7 | 8 | 0.43 | 598 | 72 | no: only 1502 latency samples (< 5000) |
| 1 | 200 | 1 / 8 / 26 | 8992 | 17 / 99 | 100.00 % | 37 | 8 | 16 | 0.65 | 1997 | 47 | yes |
| 2 | 300 | 1 / 28 / 67 | 22487 | 41 / 188 | 100.00 % | 49 | 13 | 28 | 0.90 | 4196 | 208 | yes |
| 3 | 400 | 2 / 41 / 86 | 41876 | 51 / 363 | 100.00 % | 59 | 17 | 43 | 1.22 | 7173 | 166 | yes |
| 4 | 500 | 14 / 108 / 180 | 67087 | 67 / 652 | 100.00 % | 76 | 25 | 60 | 1.65 | 10943 | 236 | yes |
| 5 | 600 | 52 / 195 / 256 | 98695 | 104 / 611 | 100.00 % | 89 | 33 | 74 | 2.02 | 15519 | 245 | yes |
| 6 | 700 | 261 / 535 / 680 | 133472 | 10239 / 30618 | 100.00 % | 100 | 51 | 88 | 2.32 | 20714 | 490 | no: k6 CPU 88 % of its core (> 85 %) |
| 7 | 800 | 3149 / 10179 / 13212 | 133851 | 23429 / 26705 | 25.02 % | 90 | 43 | 84 | 2.02 | 18927 | 1000 | no: gateways report 400 connections (< 800); ack ratio 25.02 % (< 99.9 %) |

### e1f-g4-A-r1 (valid)
- ladder A, 4 gateway(s), LB rr, config `baseline-fixed`, rep 1; 2026-12-10T13:27:17Z; git ec5a247; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 48.33 / 49.57
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 700 editors (p99 376 ms); sustained editors (p99 <= 200 ms, valid): 600
- files: `results/runs/e1f-g4-A-r1.json` (raw files are gitignored: `results/raw/e1f-g4-A-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 5 / 14 | 1497 | 19 / 164 | 100.00 % | 21 | 5 | 8 | 0.55 | 598 | 41 | no: only 1497 latency samples (< 5000) |
| 1 | 200 | 1 / 6 / 16 | 9011 | 24 / 137 | 100.00 % | 28 | 6 | 17 | 0.82 | 2006 | 45 | yes |
| 2 | 300 | 2 / 17 / 52 | 22509 | 34 / 174 | 100.00 % | 39 | 8 | 29 | 1.19 | 4207 | 166 | yes |
| 3 | 400 | 3 / 45 / 108 | 42088 | 49 / 324 | 100.00 % | 49 | 11 | 46 | 1.60 | 7210 | 248 | yes |
| 4 | 500 | 8 / 65 / 103 | 67397 | 41 / 190 | 100.00 % | 58 | 13 | 61 | 2.03 | 10959 | 100 | yes |
| 5 | 600 | 31 / 130 / 192 | 98369 | 54 / 270 | 100.00 % | 70 | 16 | 76 | 2.52 | 15540 | 194 | yes |
| 6 | 700 | 87 / 264 / 376 | 134115 | 138 / 535 | 100.00 % | 79 | 14 | 88 | 2.84 | 20709 | 240 | no: k6 CPU 88 % of its core (> 85 %); CPU-oversubscribed (2.84 cores > 2.7) |
| 7 | 800 | 318 / 882 / 1169 | 174380 | 1086 / 3591 | 100.00 % | 84 | 9 | 90 | 2.92 | 26314 | 733 | no: k6 CPU 90 % of its core (> 85 %); CPU-oversubscribed (2.92 cores > 2.7) |

### e1f-g4-A-r2 (valid)
- ladder A, 4 gateway(s), LB rr, config `baseline-fixed`, rep 2; 2026-12-10T13:33:35Z; git ec5a247; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 47.79 / 70.47
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 600 editors (p99 223 ms); sustained editors (p99 <= 200 ms, valid): 500
- files: `results/runs/e1f-g4-A-r2.json` (raw files are gitignored: `results/raw/e1f-g4-A-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 2 / 7 / 18 | 1491 | 29 / 186 | 100.00 % | 22 | 5 | 8 | 0.56 | 597 | 46 | no: only 1491 latency samples (< 5000) |
| 1 | 200 | 2 / 8 / 25 | 9009 | 39 / 178 | 100.00 % | 29 | 7 | 18 | 0.85 | 2003 | 50 | yes |
| 2 | 300 | 2 / 22 / 52 | 22505 | 29 / 138 | 100.00 % | 42 | 10 | 31 | 1.29 | 4200 | 167 | yes |
| 3 | 400 | 3 / 52 / 160 | 41940 | 40 / 317 | 100.00 % | 48 | 12 | 44 | 1.58 | 7197 | 248 | yes |
| 4 | 500 | 11 / 75 / 118 | 67605 | 35 / 274 | 100.00 % | 59 | 13 | 61 | 2.07 | 11003 | 100 | yes |
| 5 | 600 | 38 / 155 / 223 | 97926 | 59 / 367 | 100.00 % | 69 | 15 | 76 | 2.50 | 15465 | 229 | yes |
| 6 | 700 | 146 / 402 / 579 | 132883 | 195 / 837 | 100.00 % | 80 | 12 | 85 | 2.83 | 20537 | 245 | no: CPU-oversubscribed (2.83 cores > 2.7) |
| 7 | 800 | 427 / 1452 / 2132 | 170423 | 1623 / 3868 | 100.00 % | 86 | 9 | 90 | 2.96 | 25967 | 735 | no: k6 CPU 90 % of its core (> 85 %); CPU-oversubscribed (2.96 cores > 2.7) |

### e1f-g2-A-r2 (valid)
- ladder A, 2 gateway(s), LB rr, config `baseline-fixed`, rep 2; 2026-12-10T13:40:04Z; git ec5a247; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 64.73 / 86.23
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 500 editors (p99 259 ms); sustained editors (p99 <= 200 ms, valid): 400
- note: after the knee only: 31 websocket errors (> 0.1 % of 800 editors); 31 sockets closed before the end (an overloaded gateway was marked down by the load balancer health check; the steps below the knee are unaffected)
- files: `results/runs/e1f-g2-A-r2.json` (raw files are gitignored: `results/raw/e1f-g2-A-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 8 / 25 | 1495 | 13 / 169 | 100.00 % | 33 | 8 | 10 | 0.51 | 596 | 86 | no: only 1495 latency samples (< 5000) |
| 1 | 200 | 1 / 10 / 27 | 8970 | 20 / 215 | 100.00 % | 42 | 8 | 19 | 0.73 | 1991 | 86 | yes |
| 2 | 300 | 2 / 46 / 98 | 22513 | 18 / 178 | 100.00 % | 58 | 15 | 32 | 1.07 | 4201 | 222 | yes |
| 3 | 400 | 6 / 73 / 153 | 41841 | 14 / 252 | 100.00 % | 75 | 20 | 49 | 1.51 | 7174 | 166 | yes |
| 4 | 500 | 34 / 181 / 259 | 66774 | 59 / 485 | 100.00 % | 86 | 25 | 65 | 1.83 | 10927 | 243 | yes |
| 5 | 600 | 118 / 391 / 515 | 98079 | 228 / 1878 | 100.00 % | 93 | 31 | 76 | 2.07 | 15435 | 466 | yes |
| 6 | 700 | 460 / 986 / 1284 | 131835 | 27887 / 35987 | 100.00 % | 97 | 36 | 86 | 2.19 | 20472 | 969 | no: k6 CPU 86 % of its core (> 85 %) |
| 7 | 800 | 7300 / 19700 / 23570 | 144287 | 23139 / 31182 | 11.61 % | 92 | 28 | 85 | 2.01 | 16787 | 1000 | no: gateways report 400 connections (< 800); ack ratio 11.61 % (< 99.9 %) |

### e1f-g2-A-r3 (valid)
- ladder A, 2 gateway(s), LB rr, config `baseline-fixed`, rep 3; 2026-12-10T13:46:31Z; git ec5a247; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 82.52 / 84.69
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 500 editors (p99 264 ms); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e1f-g2-A-r3.json` (raw files are gitignored: `results/raw/e1f-g2-A-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 7 / 18 | 1504 | 11 / 56 | 100.00 % | 31 | 7 | 9 | 0.48 | 600 | 47 | no: only 1504 latency samples (< 5000) |
| 1 | 200 | 2 / 16 / 42 | 9005 | 21 / 159 | 100.00 % | 44 | 8 | 20 | 0.78 | 2000 | 72 | yes |
| 2 | 300 | 3 / 43 / 96 | 22469 | 32 / 328 | 100.00 % | 57 | 15 | 31 | 1.03 | 4190 | 229 | yes |
| 3 | 400 | 4 / 58 / 101 | 41786 | 31 / 207 | 100.00 % | 63 | 14 | 45 | 1.31 | 7166 | 209 | yes |
| 4 | 500 | 29 / 158 / 264 | 67121 | 75 / 604 | 100.00 % | 82 | 23 | 63 | 1.76 | 10983 | 240 | yes |
| 5 | 600 | 137 / 374 / 505 | 97726 | 336 / 1542 | 100.00 % | 94 | 40 | 76 | 2.09 | 15399 | 473 | yes |
| 6 | 700 | 705 / 1403 / 1807 | 128605 | 28101 / 36688 | 100.00 % | 97 | 44 | 85 | 2.17 | 19936 | 1000 | no: k6 CPU 85 % of its core (> 85 %) |
| 7 | 800 | 6775 / 18071 / 21945 | 161892 | 25830 / 32048 | 29.80 % | 94 | 38 | 90 | 2.12 | 15660 | 1000 | no: k6 CPU 90 % of its core (> 85 %); gateways report 400 connections (< 800); ack ratio 29.80 % (< 99.9 %) |

### e1f-g4-A-r3 (valid)
- ladder A, 4 gateway(s), LB rr, config `baseline-fixed`, rep 3; 2026-12-10T13:53:14Z; git ec5a247; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 74.02 / 88.58
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 500 editors (p99 218 ms); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e1f-g4-A-r3.json` (raw files are gitignored: `results/raw/e1f-g4-A-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 2 / 7 / 22 | 1506 | 13 / 148 | 100.00 % | 24 | 4 | 10 | 0.63 | 602 | 50 | no: only 1506 latency samples (< 5000) |
| 1 | 200 | 2 / 8 / 21 | 8962 | 12 / 64 | 100.00 % | 32 | 6 | 19 | 0.95 | 1991 | 72 | yes |
| 2 | 300 | 3 / 25 / 61 | 22487 | 14 / 103 | 100.00 % | 45 | 8 | 32 | 1.38 | 4202 | 194 | yes |
| 3 | 400 | 7 / 77 / 141 | 41757 | 24 / 244 | 100.00 % | 57 | 11 | 50 | 1.86 | 7159 | 248 | yes |
| 4 | 500 | 29 / 133 / 218 | 66774 | 49 / 422 | 100.00 % | 68 | 12 | 67 | 2.34 | 10909 | 217 | yes |
| 5 | 600 | 96 / 378 / 691 | 97114 | 124 / 1107 | 100.00 % | 73 | 11 | 74 | 2.54 | 15307 | 249 | yes |
| 6 | 700 | 180 / 555 / 968 | 132906 | 262 / 1176 | 100.00 % | 80 | 9 | 82 | 2.78 | 20534 | 250 | no: CPU-oversubscribed (2.78 cores > 2.7) |
| 7 | 800 | 928 / 2596 / 3846 | 149697 | 7430 / 12837 | 100.00 % | 85 | 10 | 82 | 2.82 | 22786 | 914 | no: CPU-oversubscribed (2.82 cores > 2.7) |

### e4-baseline-r1 (valid)
- ladder A, 2 gateway(s), LB rr, config `e4-baseline`, rep 1; 2026-12-10T13:59:51Z; git ec5a247; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 81.46 / 77.65
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e4-baseline-r1.json` (raw files are gitignored: `results/raw/e4-baseline-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 8 / 97 / 182 | 314155 | 25 / 429 | 100.00 % | 73 | 19 | 49 | 1.47 | 7180 | 240 | yes |

### e4-o1-5-r1 (valid)
- ladder A, 2 gateway(s), LB rr, config `e4-o1-5`, rep 1; 2026-12-10T14:04:25Z; git 15e4222; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: BATCH_MS=5 
- host load average (1 min) at start / end: 73.29 / 69.82
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e4-o1-5-r1.json` (raw files are gitignored: `results/raw/e4-o1-5-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 16 / 99 / 171 | 314338 | 21 / 280 | 100.00 % | 74 | 19 | 47 | 1.44 | 5723 | 226 | yes |

### e4-o1-10-r1 (valid)
- ladder A, 2 gateway(s), LB rr, config `e4-o1-10`, rep 1; 2026-12-10T14:09:00Z; git 15e4222; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: BATCH_MS=10 
- host load average (1 min) at start / end: 73.2 / 64.72
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 400 editors (p99 235 ms); sustained editors (p99 <= 200 ms, valid): none
- files: `results/runs/e4-o1-10-r1.json` (raw files are gitignored: `results/raw/e4-o1-10-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 29 / 144 / 235 | 313797 | 23 / 293 | 100.00 % | 78 | 22 | 48 | 1.50 | 5327 | 236 | yes |

### e4-o1-20-r1 (valid)
- ladder A, 2 gateway(s), LB rr, config `e4-o1-20`, rep 1; 2026-12-10T14:13:34Z; git 15e4222; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: BATCH_MS=20 
- host load average (1 min) at start / end: 58.16 / 60.64
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e4-o1-20-r1.json` (raw files are gitignored: `results/raw/e4-o1-20-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 42 / 118 / 181 | 314550 | 26 / 250 | 100.00 % | 75 | 21 | 45 | 1.42 | 5016 | 226 | yes |

### e4-o2-r1 (valid)
- ladder A, 2 gateway(s), LB rr, config `e4-o2`, rep 1; 2026-12-10T14:18:07Z; git 15e4222; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: WS_COMPRESSION=1 
- host load average (1 min) at start / end: 59.86 / 54.36
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 400 editors (p99 277 ms); sustained editors (p99 <= 200 ms, valid): none
- files: `results/runs/e4-o2-r1.json` (raw files are gitignored: `results/raw/e4-o2-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 7 / 185 / 277 | 314508 | 16 / 382 | 100.00 % | 78 | 24 | 47 | 1.50 | 7182 | 183 | yes |

### e4-o3-r1 (valid)
- ladder A, 2 gateway(s), LB hash, config `e4-o3`, rep 1; 2026-12-10T14:22:40Z; git 15e4222; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 49.06 / 54.52
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e4-o3-r1.json` (raw files are gitignored: `results/raw/e4-o3-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 2 / 31 / 57 | 314183 | 12 / 118 | 100.00 % | 57 | 14 | 43 | 1.26 | 7181 | 93 | yes |

### e4-o1-5-r2 (valid)
- ladder A, 2 gateway(s), LB rr, config `e4-o1-5`, rep 2; 2026-12-10T14:27:14Z; git 15e4222; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: BATCH_MS=5 
- host load average (1 min) at start / end: 50.76 / 50.71
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e4-o1-5-r2.json` (raw files are gitignored: `results/raw/e4-o1-5-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 12 / 58 / 104 | 314387 | 19 / 157 | 100.00 % | 63 | 17 | 42 | 1.25 | 5886 | 189 | yes |

### e4-o1-10-r2 (valid)
- ladder A, 2 gateway(s), LB rr, config `e4-o1-10`, rep 2; 2026-12-10T14:31:45Z; git 15e4222; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: BATCH_MS=10 
- host load average (1 min) at start / end: 47.14 / 38.23
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e4-o1-10-r2.json` (raw files are gitignored: `results/raw/e4-o1-10-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 21 / 61 / 103 | 314520 | 22 / 166 | 100.00 % | 60 | 16 | 40 | 1.19 | 5629 | 167 | yes |

### e4-o1-20-r2 (valid)
- ladder A, 2 gateway(s), LB rr, config `e4-o1-20`, rep 2; 2026-12-10T14:36:18Z; git 15e4222; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: BATCH_MS=20 
- host load average (1 min) at start / end: 37.41 / 64.5
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e4-o1-20-r2.json` (raw files are gitignored: `results/raw/e4-o1-20-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 40 / 100 / 159 | 314101 | 34 / 230 | 100.00 % | 68 | 19 | 43 | 1.29 | 5077 | 217 | yes |

### e4-o2-r2 (valid)
- ladder A, 2 gateway(s), LB rr, config `e4-o2`, rep 2; 2026-12-10T14:41:01Z; git 15e4222; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: WS_COMPRESSION=1 
- host load average (1 min) at start / end: 58.06 / 45.66
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 400 editors (p99 309 ms); sustained editors (p99 <= 200 ms, valid): none
- files: `results/runs/e4-o2-r2.json` (raw files are gitignored: `results/raw/e4-o2-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 7 / 197 / 309 | 314467 | 30 / 342 | 100.00 % | 76 | 23 | 47 | 1.45 | 7186 | 194 | yes |

### e4-o3-r2 (valid)
- ladder A, 2 gateway(s), LB hash, config `e4-o3`, rep 2; 2026-12-10T14:45:36Z; git 15e4222; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 44.44 / 48.58
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e4-o3-r2.json` (raw files are gitignored: `results/raw/e4-o3-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 3 / 39 / 75 | 314159 | 29 / 175 | 100.00 % | 60 | 15 | 47 | 1.31 | 7180 | 154 | yes |

### e4-baseline-r2 (valid)
- ladder A, 2 gateway(s), LB rr, config `e4-baseline`, rep 2; 2026-12-10T14:50:02Z; git 15e4222; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 45.75 / 48.1
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e4-baseline-r2.json` (raw files are gitignored: `results/raw/e4-baseline-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 4 / 56 / 98 | 314229 | 23 / 192 | 100.00 % | 68 | 19 | 47 | 1.39 | 7183 | 155 | yes |

### e4-o1-10-r3 (valid)
- ladder A, 2 gateway(s), LB rr, config `e4-o1-10`, rep 3; 2026-12-10T14:54:42Z; git 15e4222; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: BATCH_MS=10 
- host load average (1 min) at start / end: 47.91 / 56.1
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e4-o1-10-r3.json` (raw files are gitignored: `results/raw/e4-o1-10-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 23 / 83 / 146 | 314570 | 36 / 562 | 100.00 % | 68 | 18 | 44 | 1.31 | 5549 | 213 | yes |

### e4-o1-20-r3 (valid)
- ladder A, 2 gateway(s), LB rr, config `e4-o1-20`, rep 3; 2026-12-10T14:59:23Z; git 15e4222; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: BATCH_MS=20 
- host load average (1 min) at start / end: 55.94 / 49.3
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e4-o1-20-r3.json` (raw files are gitignored: `results/raw/e4-o1-20-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 39 / 89 / 133 | 314572 | 36 / 314 | 100.00 % | 64 | 18 | 41 | 1.23 | 5125 | 155 | yes |

### e4-o2-r3 (valid)
- ladder A, 2 gateway(s), LB rr, config `e4-o2`, rep 3; 2026-12-10T15:03:56Z; git 15e4222; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: WS_COMPRESSION=1 
- host load average (1 min) at start / end: 41.64 / 69.11
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 400 editors (p99 319 ms); sustained editors (p99 <= 200 ms, valid): none
- files: `results/runs/e4-o2-r3.json` (raw files are gitignored: `results/raw/e4-o2-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 7 / 187 / 319 | 314061 | 35 / 346 | 100.00 % | 75 | 21 | 46 | 1.42 | 7182 | 194 | yes |

### e4-o3-r3 (valid)
- ladder A, 2 gateway(s), LB hash, config `e4-o3`, rep 3; 2026-12-10T15:08:37Z; git 15e4222; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 63.42 / 57.55
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e4-o3-r3.json` (raw files are gitignored: `results/raw/e4-o3-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 3 / 41 / 78 | 314718 | 25 / 253 | 100.00 % | 59 | 14 | 46 | 1.28 | 7193 | 98 | yes |

### e4-baseline-r3 (valid)
- ladder A, 2 gateway(s), LB rr, config `e4-baseline`, rep 3; 2026-12-10T15:13:03Z; git 15e4222; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 52.59 / 32.47
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e4-baseline-r3.json` (raw files are gitignored: `results/raw/e4-baseline-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 2 / 51 / 104 | 315014 | 20 / 266 | 100.00 % | 64 | 18 | 44 | 1.30 | 7201 | 203 | yes |

### e4-o1-5-r3 (valid)
- ladder A, 2 gateway(s), LB rr, config `e4-o1-5`, rep 3; 2026-12-10T15:17:35Z; git 15e4222; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: BATCH_MS=5 
- host load average (1 min) at start / end: 30.93 / 36.11
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e4-o1-5-r3.json` (raw files are gitignored: `results/raw/e4-o1-5-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 11 / 53 / 98 | 314401 | 22 / 148 | 100.00 % | 64 | 18 | 42 | 1.26 | 5904 | 97 | yes |

### e4-o1o3-r1 (valid)
- ladder A, 2 gateway(s), LB hash, config `e4-o1o3`, rep 1; 2026-12-10T15:22:39Z; git 15e4222; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: BATCH_MS=5 
- host load average (1 min) at start / end: 37.64 / 32.82
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e4-o1o3-r1.json` (raw files are gitignored: `results/raw/e4-o1o3-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 7 / 31 / 60 | 314982 | 22 / 133 | 100.00 % | 54 | 14 | 41 | 1.16 | 5986 | 94 | yes |

### e4-o1o3-r2 (valid)
- ladder A, 2 gateway(s), LB hash, config `e4-o1o3`, rep 2; 2026-12-10T15:27:02Z; git 15e4222; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: BATCH_MS=5 
- host load average (1 min) at start / end: 30.37 / 22.88
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e4-o1o3-r2.json` (raw files are gitignored: `results/raw/e4-o1o3-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 7 / 36 / 68 | 314882 | 14 / 251 | 100.00 % | 56 | 14 | 42 | 1.20 | 5961 | 94 | yes |

### e4-o1o3-r3 (valid)
- ladder A, 2 gateway(s), LB hash, config `e4-o1o3`, rep 3; 2026-12-10T15:31:25Z; git 15e4222; k6 1.4.0
- k6: 1 steps x 400 editors, 240 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: BATCH_MS=5 
- host load average (1 min) at start / end: 21.88 / 30.94
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e4-o1o3-r3.json` (raw files are gitignored: `results/raw/e4-o1o3-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 400 | 7 / 30 / 56 | 314860 | 13 / 143 | 100.00 % | 55 | 14 | 41 | 1.19 | 5987 | 93 | yes |

### e1h-g2-A-r1 (valid)
- ladder A, 2 gateway(s), LB hash, config `hash-routing`, rep 1; 2026-12-10T15:43:00Z; git 15e4222; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 44.75 / 53.4
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 600 editors (p99 378 ms); sustained editors (p99 <= 200 ms, valid): 500
- note: after the knee only: 434 websocket errors (> 0.1 % of 800 editors); 434 sockets closed before the end; only 794/800 editors ever connected (an overloaded gateway was marked down by the load balancer health check; the steps below the knee are unaffected)
- files: `results/runs/e1h-g2-A-r1.json` (raw files are gitignored: `results/raw/e1h-g2-A-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 4 / 12 | 1509 | 27 / 132 | 100.00 % | 27 | 7 | 9 | 0.43 | 603 | 72 | no: only 1509 latency samples (< 5000) |
| 1 | 200 | 1 / 8 / 28 | 9050 | 36 / 204 | 100.00 % | 34 | 9 | 18 | 0.63 | 2011 | 48 | yes |
| 2 | 300 | 2 / 17 / 40 | 22441 | 41 / 258 | 100.00 % | 46 | 11 | 31 | 0.92 | 4190 | 86 | yes |
| 3 | 400 | 3 / 56 / 132 | 42120 | 35 / 349 | 100.00 % | 59 | 16 | 47 | 1.30 | 7215 | 222 | yes |
| 4 | 500 | 14 / 106 / 177 | 67101 | 59 / 381 | 100.00 % | 72 | 19 | 63 | 1.69 | 10938 | 236 | yes |
| 5 | 600 | 74 / 261 / 378 | 97819 | 208 / 2311 | 100.00 % | 84 | 30 | 77 | 2.04 | 15499 | 363 | yes |
| 6 | 700 | 70 / 1507 / 2001 | 76418 | 60 / 485 | 65.85 % | 65 | 24 | 63 | 1.60 | 11074 | 1000 | no: only 694/700 editors connected; gateways report 266 connections (< 700); ack ratio 65.85 % (< 99.9 %) |
| 7 | 800 | 71 / 245 / 320 | 68337 | 132 / 1084 | 100.00 % | 62 | 26 | 62 | 1.58 | 10597 | 363 | no: only 794/800 editors connected; gateways report 366 connections (< 800) |

### e1h-g4-A-r1 (valid)
- ladder A, 4 gateway(s), LB hash, config `hash-routing`, rep 1; 2026-12-10T15:49:57Z; git 15e4222; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 51.31 / 51.77
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 700 editors (p99 279 ms); sustained editors (p99 <= 200 ms, valid): 600
- files: `results/runs/e1h-g4-A-r1.json` (raw files are gitignored: `results/raw/e1h-g4-A-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 4 / 9 | 1494 | 18 / 136 | 100.00 % | 19 | 4 | 9 | 0.53 | 597 | 36 | no: only 1494 latency samples (< 5000) |
| 1 | 200 | 1 / 5 / 20 | 9007 | 20 / 162 | 100.00 % | 25 | 6 | 18 | 0.79 | 2004 | 50 | yes |
| 2 | 300 | 2 / 11 / 24 | 22519 | 23 / 125 | 100.00 % | 32 | 7 | 32 | 1.13 | 4209 | 50 | yes |
| 3 | 400 | 2 / 28 / 45 | 41738 | 30 / 191 | 100.00 % | 37 | 8 | 47 | 1.43 | 7155 | 50 | yes |
| 4 | 500 | 5 / 53 / 77 | 66931 | 24 / 136 | 100.00 % | 46 | 8 | 63 | 1.88 | 10929 | 94 | yes |
| 5 | 600 | 24 / 100 / 171 | 97923 | 44 / 262 | 100.00 % | 55 | 9 | 79 | 2.33 | 15480 | 167 | yes |
| 6 | 700 | 58 / 184 / 279 | 133908 | 89 / 467 | 100.00 % | 61 | 8 | 94 | 2.66 | 20736 | 226 | no: k6 CPU 94 % of its core (> 85 %) |
| 7 | 800 | 218 / 581 / 919 | 174475 | 330 / 2555 | 100.00 % | 68 | 7 | 94 | 2.86 | 26555 | 470 | no: k6 CPU 94 % of its core (> 85 %); CPU-oversubscribed (2.86 cores > 2.7) |

### e1h-g4-A-r2 (valid)
- ladder A, 4 gateway(s), LB hash, config `hash-routing`, rep 2; 2026-12-10T15:56:21Z; git 15e4222; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 51.59 / 51.51
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 700 editors (p99 252 ms); sustained editors (p99 <= 200 ms, valid): 600
- files: `results/runs/e1h-g4-A-r2.json` (raw files are gitignored: `results/raw/e1h-g4-A-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 5 / 10 | 1491 | 14 / 111 | 100.00 % | 20 | 5 | 9 | 0.56 | 599 | 47 | no: only 1491 latency samples (< 5000) |
| 1 | 200 | 1 / 5 / 18 | 9002 | 23 / 125 | 100.00 % | 25 | 7 | 18 | 0.79 | 2000 | 97 | yes |
| 2 | 300 | 1 / 10 / 27 | 22439 | 29 / 253 | 100.00 % | 31 | 7 | 31 | 1.08 | 4186 | 72 | yes |
| 3 | 400 | 3 / 33 / 56 | 41968 | 17 / 92 | 100.00 % | 40 | 8 | 48 | 1.55 | 7194 | 86 | yes |
| 4 | 500 | 6 / 59 / 99 | 67410 | 29 / 201 | 100.00 % | 46 | 8 | 64 | 1.90 | 10995 | 99 | yes |
| 5 | 600 | 28 / 115 / 163 | 98111 | 49 / 329 | 100.00 % | 56 | 10 | 79 | 2.35 | 15473 | 222 | yes |
| 6 | 700 | 53 / 169 / 252 | 134729 | 103 / 939 | 100.00 % | 59 | 8 | 91 | 2.57 | 20781 | 235 | no: k6 CPU 91 % of its core (> 85 %) |
| 7 | 800 | 132 / 518 / 802 | 177021 | 192 / 5833 | 100.00 % | 66 | 8 | 97 | 2.84 | 26872 | 497 | no: k6 CPU 97 % of its core (> 85 %); CPU-oversubscribed (2.84 cores > 2.7) |

### e1h-g2-A-r2 (valid)
- ladder A, 2 gateway(s), LB hash, config `hash-routing`, rep 2; 2026-12-10T16:02:53Z; git 15e4222; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 47.78 / 59.9
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 500 editors (p99 343 ms); sustained editors (p99 <= 200 ms, valid): 400
- note: after the knee only: 43 websocket errors (> 0.1 % of 800 editors) (an overloaded gateway was marked down by the load balancer health check; the steps below the knee are unaffected)
- files: `results/runs/e1h-g2-A-r2.json` (raw files are gitignored: `results/raw/e1h-g2-A-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 4 / 14 | 1481 | 23 / 232 | 100.00 % | 28 | 7 | 9 | 0.45 | 594 | 72 | no: only 1481 latency samples (< 5000) |
| 1 | 200 | 1 / 10 / 34 | 8981 | 33 / 157 | 100.00 % | 41 | 10 | 22 | 0.74 | 1998 | 86 | yes |
| 2 | 300 | 2 / 31 / 69 | 22446 | 36 / 172 | 100.00 % | 54 | 12 | 36 | 1.07 | 4193 | 166 | yes |
| 3 | 400 | 5 / 74 / 115 | 41736 | 47 / 237 | 100.00 % | 66 | 16 | 52 | 1.43 | 7146 | 166 | yes |
| 4 | 500 | 46 / 245 / 343 | 67225 | 105 / 809 | 100.00 % | 84 | 32 | 71 | 1.91 | 10920 | 430 | yes |
| 5 | 600 | 209 / 994 / 1690 | 97334 | 12233 / 28832 | 100.00 % | 92 | 36 | 84 | 2.16 | 15378 | 1000 | yes |
| 6 | 700 | 1764 / 10662 / 15968 | 117988 | 22376 / 42624 | 100.00 % | 96 | 38 | 92 | 2.26 | 14522 | 1000 | no: k6 CPU 92 % of its core (> 85 %); gateways report 280 connections (< 700) |
| 7 | 800 | 4607 / 21285 / 24561 | 137139 | 8022 / 32017 | 44.05 % | 98 | 36 | 93 | 2.30 | 17772 | 1000 | no: k6 CPU 93 % of its core (> 85 %); gateways report 320 connections (< 800); ack ratio 44.05 % (< 99.9 %) |

### e1h-g2-A-r3 (valid)
- ladder A, 2 gateway(s), LB hash, config `hash-routing`, rep 3; 2026-12-10T16:09:28Z; git 15e4222; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 59.43 / 60.71
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 500 editors (p99 239 ms); sustained editors (p99 <= 200 ms, valid): 400
- note: after the knee only: 800 websocket errors (> 0.1 % of 800 editors); 800 sockets closed before the end; only 790/800 editors ever connected (an overloaded gateway was marked down by the load balancer health check; the steps below the knee are unaffected)
- files: `results/runs/e1h-g2-A-r3.json` (raw files are gitignored: `results/raw/e1h-g2-A-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 5 / 15 | 1497 | 37 / 182 | 100.00 % | 32 | 8 | 11 | 0.51 | 599 | 47 | no: only 1497 latency samples (< 5000) |
| 1 | 200 | 1 / 14 / 48 | 8912 | 38 / 170 | 100.00 % | 40 | 9 | 22 | 0.73 | 1984 | 93 | yes |
| 2 | 300 | 2 / 33 / 61 | 22443 | 42 / 354 | 100.00 % | 55 | 13 | 36 | 1.08 | 4194 | 166 | yes |
| 3 | 400 | 4 / 55 / 84 | 41898 | 47 / 201 | 100.00 % | 63 | 16 | 51 | 1.37 | 7184 | 98 | yes |
| 4 | 500 | 21 / 131 / 239 | 67110 | 56 / 538 | 100.00 % | 80 | 22 | 68 | 1.82 | 10943 | 240 | yes |
| 5 | 600 | 84 / 272 / 360 | 97647 | 157 / 801 | 100.00 % | 91 | 30 | 78 | 2.12 | 15399 | 360 | yes |
| 6 | 700 | 116 / 362 / 567 | 134161 | 288 / 1404 | 100.00 % | 97 | 34 | 88 | 2.35 | 20688 | 365 | no: k6 CPU 88 % of its core (> 85 %) |
| 7 | 800 | 1022 / 2398 / 2948 | 66107 | 0 / 0 | 0.00 % | 52 | 23 | 45 | 1.15 | 7173 | 1000 | no: only 790/800 editors connected; gateways report 0 connections (< 800); ack ratio 0.00 % (< 99.9 %) |

### e1h-g4-A-r3 (valid)
- ladder A, 4 gateway(s), LB hash, config `hash-routing`, rep 3; 2026-12-10T16:16:12Z; git 15e4222; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 58.9 / 71.57
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 600 editors (p99 477 ms); sustained editors (p99 <= 200 ms, valid): 500
- files: `results/runs/e1h-g4-A-r3.json` (raw files are gitignored: `results/raw/e1h-g4-A-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 5 / 13 | 1487 | 24 / 112 | 100.00 % | 23 | 5 | 11 | 0.63 | 594 | 44 | no: only 1487 latency samples (< 5000) |
| 1 | 200 | 2 / 9 / 28 | 8969 | 33 / 164 | 100.00 % | 30 | 7 | 23 | 0.93 | 1993 | 72 | yes |
| 2 | 300 | 2 / 23 / 51 | 22509 | 37 / 248 | 100.00 % | 36 | 7 | 37 | 1.25 | 4199 | 99 | yes |
| 3 | 400 | 4 / 54 / 86 | 41887 | 44 / 207 | 100.00 % | 43 | 8 | 52 | 1.61 | 7182 | 97 | yes |
| 4 | 500 | 20 / 122 / 197 | 66858 | 54 / 307 | 100.00 % | 54 | 10 | 72 | 2.15 | 10904 | 208 | yes |
| 5 | 600 | 74 / 284 / 477 | 97243 | 112 / 618 | 100.00 % | 62 | 10 | 84 | 2.52 | 15328 | 235 | yes |
| 6 | 700 | 191 / 717 / 1220 | 130901 | 304 / 1694 | 100.00 % | 70 | 9 | 92 | 2.82 | 20275 | 496 | no: k6 CPU 92 % of its core (> 85 %); CPU-oversubscribed (2.82 cores > 2.7) |
| 7 | 800 | 845 / 1970 / 2726 | 157825 | 1034 / 25895 | 86.80 % | 74 | 9 | 91 | 2.86 | 24262 | 1000 | no: k6 CPU 91 % of its core (> 85 %); CPU-oversubscribed (2.86 cores > 2.7); ack ratio 86.80 % (< 99.9 %) |

### e5a-g1-A-r1 (valid)
- ladder A, 1 gateway(s), LB hash, config `final`, rep 1; 2026-12-10T16:50:38Z; git 5e39267; k6 1.4.0
- k6: 8 steps x 50 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/2
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 43.7 / 46
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e5a-g1-A-r1.json` (raw files are gitignored: `results/raw/e5a-g1-A-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 50 | 0 / 0 / 0 | 0 | 22 / 265 | 100.00 % | 28 | 9 | 4 | 0.24 | 200 | 93 | no: only 0 latency samples (< 5000) |
| 1 | 100 | 1 / 5 / 20 | 2963 | 17 / 134 | 100.00 % | 33 | 9 | 9 | 0.33 | 593 | 49 | no: only 2963 latency samples (< 5000) |
| 2 | 150 | 1 / 15 / 46 | 9022 | 16 / 162 | 100.00 % | 46 | 12 | 14 | 0.47 | 1205 | 210 | yes |
| 3 | 200 | 1 / 12 / 33 | 17943 | 20 / 102 | 100.00 % | 50 | 12 | 19 | 0.54 | 1991 | 49 | yes |
| 4 | 250 | 1 / 26 / 50 | 30050 | 18 / 141 | 100.00 % | 61 | 16 | 25 | 0.69 | 3002 | 97 | yes |
| 5 | 300 | 2 / 33 / 56 | 44858 | 24 / 179 | 100.00 % | 68 | 19 | 32 | 0.80 | 4188 | 95 | yes |
| 6 | 350 | 2 / 70 / 142 | 62880 | 25 / 290 | 100.00 % | 74 | 24 | 40 | 0.95 | 5586 | 236 | yes |
| 7 | 400 | 7 / 93 / 127 | 83644 | 46 / 372 | 100.00 % | 85 | 36 | 47 | 1.10 | 7172 | 242 | yes |

### e5a-g2-A-r1 (valid)
- ladder A, 2 gateway(s), LB hash, config `final`, rep 1; 2026-12-10T16:57:18Z; git 42823b1; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 45.73 / 53.18
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 600 editors (p99 215 ms); sustained editors (p99 <= 200 ms, valid): 500
- files: `results/runs/e5a-g2-A-r1.json` (raw files are gitignored: `results/raw/e5a-g2-A-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 3 / 11 | 1501 | 36 / 255 | 100.00 % | 24 | 7 | 8 | 0.38 | 599 | 47 | no: only 1501 latency samples (< 5000) |
| 1 | 200 | 1 / 5 / 18 | 8946 | 35 / 108 | 100.00 % | 30 | 7 | 16 | 0.55 | 1987 | 47 | yes |
| 2 | 300 | 1 / 14 / 37 | 22435 | 41 / 327 | 100.00 % | 43 | 10 | 29 | 0.86 | 4192 | 166 | yes |
| 3 | 400 | 3 / 38 / 60 | 42027 | 78 / 2080 | 100.00 % | 53 | 12 | 45 | 1.17 | 7199 | 91 | yes |
| 4 | 500 | 8 / 75 / 146 | 67431 | 69 / 424 | 100.00 % | 66 | 16 | 60 | 1.56 | 10981 | 208 | yes |
| 5 | 600 | 33 / 158 / 215 | 98454 | 111 / 724 | 100.00 % | 80 | 25 | 75 | 1.95 | 15496 | 241 | yes |
| 6 | 700 | 223 / 928 / 1357 | 132039 | 17366 / 28063 | 100.00 % | 88 | 30 | 86 | 2.18 | 20680 | 977 | no: k6 CPU 86 % of its core (> 85 %) |
| 7 | 800 | 2157 / 11930 / 16016 | 155498 | 218 / 25764 | 52.21 % | 92 | 32 | 91 | 2.21 | 18700 | 1000 | no: k6 CPU 91 % of its core (> 85 %); gateways report 304 connections (< 800); ack ratio 52.21 % (< 99.9 %) |

### e5a-g4-A-r1 (valid)
- ladder A, 4 gateway(s), LB hash, config `final`, rep 1; 2026-12-10T17:04:00Z; git 42823b1; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 50.14 / 54.18
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 700 editors (p99 208 ms); sustained editors (p99 <= 200 ms, valid): 600
- files: `results/runs/e5a-g4-A-r1.json` (raw files are gitignored: `results/raw/e5a-g4-A-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 3 / 8 | 1510 | 18 / 169 | 100.00 % | 19 | 4 | 8 | 0.51 | 601 | 36 | no: only 1510 latency samples (< 5000) |
| 1 | 200 | 1 / 5 / 17 | 8976 | 29 / 152 | 100.00 % | 23 | 6 | 17 | 0.73 | 1998 | 81 | yes |
| 2 | 300 | 1 / 9 / 25 | 22441 | 41 / 1416 | 100.00 % | 28 | 6 | 29 | 0.98 | 4191 | 47 | yes |
| 3 | 400 | 2 / 27 / 46 | 42021 | 34 / 152 | 100.00 % | 35 | 7 | 45 | 1.35 | 7201 | 50 | yes |
| 4 | 500 | 4 / 48 / 71 | 67195 | 50 / 255 | 100.00 % | 41 | 8 | 60 | 1.70 | 10951 | 50 | yes |
| 5 | 600 | 17 / 82 / 114 | 98509 | 55 / 194 | 100.00 % | 51 | 9 | 76 | 2.18 | 15494 | 99 | yes |
| 6 | 700 | 43 / 138 / 208 | 134936 | 83 / 341 | 100.00 % | 57 | 8 | 90 | 2.52 | 20777 | 195 | no: k6 CPU 90 % of its core (> 85 %) |
| 7 | 800 | 124 / 280 / 351 | 176985 | 194 / 844 | 100.00 % | 66 | 6 | 95 | 2.81 | 26770 | 242 | no: k6 CPU 95 % of its core (> 85 %); CPU-oversubscribed (2.81 cores > 2.7) |

### e5a-g4-A-r2 (valid)
- ladder A, 4 gateway(s), LB hash, config `final`, rep 2; 2026-12-10T17:10:30Z; git 42823b1; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 53.93 / 48.69
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 700 editors (p99 248 ms); sustained editors (p99 <= 200 ms, valid): 600
- files: `results/runs/e5a-g4-A-r2.json` (raw files are gitignored: `results/raw/e5a-g4-A-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 4 / 9 | 1494 | 32 / 437 | 100.00 % | 18 | 4 | 9 | 0.50 | 597 | 49 | no: only 1494 latency samples (< 5000) |
| 1 | 200 | 1 / 5 / 16 | 9014 | 31 / 257 | 100.00 % | 23 | 5 | 17 | 0.72 | 2002 | 50 | yes |
| 2 | 300 | 1 / 10 / 22 | 22394 | 31 / 182 | 100.00 % | 29 | 6 | 29 | 1.01 | 4192 | 72 | yes |
| 3 | 400 | 2 / 27 / 48 | 41909 | 39 / 222 | 100.00 % | 34 | 7 | 44 | 1.32 | 7185 | 50 | yes |
| 4 | 500 | 5 / 50 / 76 | 67375 | 54 / 431 | 100.00 % | 40 | 8 | 59 | 1.66 | 10993 | 89 | yes |
| 5 | 600 | 18 / 96 / 156 | 98244 | 72 / 415 | 100.00 % | 48 | 8 | 75 | 2.09 | 15460 | 166 | yes |
| 6 | 700 | 42 / 168 / 248 | 135105 | 78 / 418 | 100.00 % | 56 | 9 | 89 | 2.47 | 20818 | 226 | no: k6 CPU 89 % of its core (> 85 %) |
| 7 | 800 | 121 / 298 / 442 | 174810 | 181 / 840 | 100.00 % | 65 | 8 | 94 | 2.81 | 26806 | 239 | no: k6 CPU 94 % of its core (> 85 %); CPU-oversubscribed (2.81 cores > 2.7) |

### e5a-g2-A-r2 (valid)
- ladder A, 2 gateway(s), LB hash, config `final`, rep 2; 2026-12-10T17:16:59Z; git 42823b1; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 46.12 / 49.2
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 600 editors (p99 222 ms); sustained editors (p99 <= 200 ms, valid): 500
- files: `results/runs/e5a-g2-A-r2.json` (raw files are gitignored: `results/raw/e5a-g2-A-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 4 / 12 | 1508 | 16 / 380 | 100.00 % | 25 | 6 | 8 | 0.40 | 601 | 47 | no: only 1508 latency samples (< 5000) |
| 1 | 200 | 1 / 5 / 17 | 8967 | 28 / 256 | 100.00 % | 31 | 7 | 16 | 0.58 | 1989 | 45 | yes |
| 2 | 300 | 1 / 12 / 30 | 22486 | 29 / 291 | 100.00 % | 42 | 9 | 28 | 0.85 | 4203 | 86 | yes |
| 3 | 400 | 2 / 29 / 51 | 42008 | 50 / 539 | 100.00 % | 52 | 11 | 44 | 1.17 | 7203 | 91 | yes |
| 4 | 500 | 5 / 54 / 92 | 67310 | 55 / 529 | 100.00 % | 64 | 16 | 59 | 1.52 | 10957 | 208 | yes |
| 5 | 600 | 23 / 124 / 222 | 99124 | 72 / 685 | 100.00 % | 78 | 23 | 74 | 1.93 | 15560 | 229 | yes |
| 6 | 700 | 103 / 289 / 367 | 134031 | 242 / 1325 | 100.00 % | 94 | 37 | 89 | 2.31 | 20746 | 365 | no: k6 CPU 89 % of its core (> 85 %) |
| 7 | 800 | 337 / 3643 / 5302 | 168684 | 775 / 24018 | 63.93 % | 97 | 47 | 93 | 2.38 | 22039 | 982 | no: k6 CPU 93 % of its core (> 85 %); gateways report 368 connections (< 800); ack ratio 63.93 % (< 99.9 %) |

### e5a-g1-A-r2 (valid)
- ladder A, 1 gateway(s), LB hash, config `final`, rep 2; 2026-12-10T17:23:28Z; git 42823b1; k6 1.4.0
- k6: 8 steps x 50 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/2
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 48.52 / 45.13
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e5a-g1-A-r2.json` (raw files are gitignored: `results/raw/e5a-g1-A-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 50 | 0 / 0 / 0 | 0 | 22 / 136 | 100.00 % | 26 | 6 | 4 | 0.22 | 202 | 43 | no: only 0 latency samples (< 5000) |
| 1 | 100 | 1 / 4 / 14 | 3034 | 24 / 170 | 100.00 % | 30 | 7 | 8 | 0.30 | 606 | 48 | no: only 3034 latency samples (< 5000) |
| 2 | 150 | 1 / 10 / 34 | 8994 | 14 / 116 | 100.00 % | 42 | 10 | 13 | 0.43 | 1199 | 86 | yes |
| 3 | 200 | 1 / 9 / 26 | 18033 | 13 / 87 | 100.00 % | 48 | 11 | 18 | 0.54 | 2001 | 49 | yes |
| 4 | 250 | 1 / 21 / 44 | 29835 | 14 / 120 | 100.00 % | 56 | 13 | 24 | 0.65 | 2983 | 86 | yes |
| 5 | 300 | 2 / 30 / 47 | 44900 | 16 / 117 | 100.00 % | 67 | 19 | 31 | 0.81 | 4194 | 93 | yes |
| 6 | 350 | 2 / 55 / 97 | 62892 | 22 / 230 | 100.00 % | 75 | 22 | 40 | 0.96 | 5595 | 208 | yes |
| 7 | 400 | 11 / 106 / 158 | 83797 | 39 / 394 | 100.00 % | 89 | 35 | 49 | 1.15 | 7184 | 243 | yes |

### e5a-g1-A-r3 (valid)
- ladder A, 1 gateway(s), LB hash, config `final`, rep 3; 2026-12-10T17:29:47Z; git 42823b1; k6 1.4.0
- k6: 8 steps x 50 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/2
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 45.92 / 32.76
- audit: 50 documents, 400 editors' acknowledged prefixes checked, **0 missing**
- result: no step above 200 ms (ladder- or generator-limited, highest step 400 editors); sustained editors (p99 <= 200 ms, valid): 400
- files: `results/runs/e5a-g1-A-r3.json` (raw files are gitignored: `results/raw/e5a-g1-A-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 50 | 0 / 0 / 0 | 0 | 11 / 140 | 100.00 % | 26 | 7 | 4 | 0.22 | 202 | 47 | no: only 0 latency samples (< 5000) |
| 1 | 100 | 1 / 4 / 10 | 2991 | 7 / 37 | 100.00 % | 32 | 6 | 8 | 0.33 | 600 | 25 | no: only 2991 latency samples (< 5000) |
| 2 | 150 | 1 / 9 / 31 | 8987 | 15 / 136 | 100.00 % | 41 | 10 | 13 | 0.42 | 1197 | 93 | yes |
| 3 | 200 | 1 / 9 / 35 | 17940 | 13 / 92 | 100.00 % | 47 | 12 | 17 | 0.52 | 1994 | 86 | yes |
| 4 | 250 | 1 / 23 / 45 | 29977 | 18 / 159 | 100.00 % | 55 | 16 | 23 | 0.63 | 2995 | 93 | yes |
| 5 | 300 | 1 / 31 / 59 | 44992 | 18 / 201 | 100.00 % | 67 | 22 | 31 | 0.79 | 4198 | 97 | yes |
| 6 | 350 | 2 / 52 / 101 | 62821 | 29 / 218 | 100.00 % | 74 | 26 | 40 | 0.95 | 5575 | 229 | yes |
| 7 | 400 | 13 / 129 / 178 | 83650 | 60 / 404 | 100.00 % | 90 | 44 | 49 | 1.16 | 7167 | 244 | yes |

### e5a-g2-A-r3 (valid)
- ladder A, 2 gateway(s), LB hash, config `final`, rep 3; 2026-12-10T17:36:34Z; git 42823b1; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 29.02 / 38.04
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 600 editors (p99 223 ms); sustained editors (p99 <= 200 ms, valid): 500
- note: after the knee only: 3 websocket errors (> 0.1 % of 800 editors); 3 sockets closed before the end; only 797/800 editors ever connected (an overloaded gateway was marked down by the load balancer health check; the steps below the knee are unaffected)
- files: `results/runs/e5a-g2-A-r3.json` (raw files are gitignored: `results/raw/e5a-g2-A-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 3 / 9 | 1498 | 60 / 1288 | 100.00 % | 22 | 7 | 7 | 0.34 | 597 | 47 | no: only 1498 latency samples (< 5000) |
| 1 | 200 | 1 / 6 / 20 | 9011 | 21 / 120 | 100.00 % | 33 | 9 | 16 | 0.60 | 2004 | 48 | yes |
| 2 | 300 | 1 / 9 / 30 | 22498 | 28 / 208 | 100.00 % | 44 | 11 | 28 | 0.88 | 4195 | 47 | yes |
| 3 | 400 | 2 / 28 / 61 | 41877 | 31 / 170 | 100.00 % | 55 | 14 | 44 | 1.21 | 7189 | 95 | yes |
| 4 | 500 | 4 / 51 / 97 | 67312 | 50 / 289 | 100.00 % | 68 | 19 | 60 | 1.60 | 10973 | 166 | yes |
| 5 | 600 | 22 / 142 / 223 | 98188 | 62 / 678 | 100.00 % | 84 | 27 | 76 | 2.05 | 15484 | 241 | yes |
| 6 | 700 | 159 / 516 / 731 | 135340 | 7312 / 27863 | 100.00 % | 94 | 41 | 89 | 2.36 | 20521 | 873 | no: k6 CPU 89 % of its core (> 85 %) |
| 7 | 800 | 598 / 9495 / 12575 | 161678 | 1252 / 26759 | 60.09 % | 97 | 44 | 94 | 2.37 | 19493 | 1000 | no: k6 CPU 94 % of its core (> 85 %); only 797/800 editors connected; gateways report 352 connections (< 800); ack ratio 60.09 % (< 99.9 %) |

### e5b-g2-B-r1 (valid)
- ladder B, 2 gateway(s), LB hash, config `final`, rep 1; 2026-12-10T17:43:48Z; git 42823b1; k6 1.4.0
- k6: 8 steps x 200 editors, 45 s per step (ramp 10 s), 320 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 29.4 / 33.19
- audit: 320 documents, 1600 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 1000 editors (p99 212 ms); sustained editors (p99 <= 200 ms, valid): 800
- note: after the knee only: 656 websocket errors (> 0.1 % of 1600 editors); 1 sockets closed before the end; only 1599/1600 editors ever connected (an overloaded gateway was marked down by the load balancer health check; the steps below the knee are unaffected)
- files: `results/runs/e5b-g2-B-r1.json` (raw files are gitignored: `results/raw/e5b-g2-B-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 200 | 1 / 6 / 23 | 12004 | 28 / 262 | 100.00 % | 35 | 9 | 17 | 0.63 | 2402 | 72 | yes |
| 1 | 400 | 1 / 11 / 35 | 23978 | 30 / 246 | 100.00 % | 48 | 11 | 31 | 0.95 | 4795 | 73 | yes |
| 2 | 600 | 1 / 39 / 71 | 35996 | 42 / 231 | 100.00 % | 60 | 15 | 43 | 1.23 | 7194 | 94 | yes |
| 3 | 800 | 2 / 82 / 133 | 47791 | 78 / 1502 | 100.00 % | 71 | 22 | 53 | 1.49 | 9557 | 222 | yes |
| 4 | 1000 | 21 / 142 / 212 | 60118 | 69 / 451 | 100.00 % | 86 | 35 | 66 | 1.82 | 11980 | 242 | yes |
| 5 | 1200 | 121 / 397 / 505 | 70923 | 1166 / 15219 | 100.00 % | 97 | 55 | 78 | 2.09 | 14224 | 478 | yes |
| 6 | 1400 | 632 / 3934 / 5407 | 84242 | 9089 / 15452 | 100.00 % | 96 | 56 | 85 | 2.12 | 14977 | 1000 | no: only 1399/1400 editors connected; gateways report 625 connections (< 1400) |
| 7 | 1600 | 817 / 3444 / 4394 | 87892 | 10813 / 15254 | 84.93 % | 97 | 54 | 89 | 2.16 | 16834 | 1000 | no: k6 CPU 89 % of its core (> 85 %); only 1599/1600 editors connected; ack ratio 84.93 % (< 99.9 %) |

### e5b-g4-B-r1 (valid)
- ladder B, 4 gateway(s), LB hash, config `final`, rep 1; 2026-12-10T17:50:27Z; git 42823b1; k6 1.4.0
- k6: 8 steps x 200 editors, 45 s per step (ramp 10 s), 320 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 36.49 / 45.33
- audit: 320 documents, 1600 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 1200 editors (p99 243 ms); sustained editors (p99 <= 200 ms, valid): 1000
- files: `results/runs/e5b-g4-B-r1.json` (raw files are gitignored: `results/raw/e5b-g4-B-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 200 | 1 / 5 / 17 | 12014 | 8 / 151 | 100.00 % | 27 | 6 | 17 | 0.82 | 2400 | 50 | yes |
| 1 | 400 | 1 / 10 / 25 | 23906 | 17 / 187 | 100.00 % | 33 | 7 | 30 | 1.14 | 4786 | 72 | yes |
| 2 | 600 | 2 / 38 / 70 | 35933 | 26 / 169 | 100.00 % | 41 | 8 | 43 | 1.47 | 7187 | 97 | yes |
| 3 | 800 | 4 / 81 / 119 | 47778 | 51 / 503 | 100.00 % | 47 | 9 | 55 | 1.74 | 9558 | 99 | yes |
| 4 | 1000 | 8 / 135 / 173 | 59713 | 29 / 198 | 100.00 % | 56 | 11 | 66 | 2.10 | 11933 | 166 | yes |
| 5 | 1200 | 29 / 187 / 243 | 71325 | 65 / 309 | 100.00 % | 63 | 12 | 76 | 2.38 | 14272 | 208 | yes |
| 6 | 1400 | 82 / 268 / 346 | 82440 | 128 / 483 | 100.00 % | 69 | 12 | 86 | 2.64 | 16522 | 226 | no: k6 CPU 86 % of its core (> 85 %) |
| 7 | 1600 | 202 / 570 / 818 | 89893 | 252 / 897 | 100.00 % | 73 | 10 | 89 | 2.79 | 18032 | 242 | no: k6 CPU 89 % of its core (> 85 %); CPU-oversubscribed (2.79 cores > 2.7) |

### e5b-g4-B-r2 (valid)
- ladder B, 4 gateway(s), LB hash, config `final`, rep 2; 2026-12-10T17:56:53Z; git 42823b1; k6 1.4.0
- k6: 8 steps x 200 editors, 45 s per step (ramp 10 s), 320 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 44.98 / 45.72
- audit: 320 documents, 1600 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 1200 editors (p99 263 ms); sustained editors (p99 <= 200 ms, valid): 1000
- files: `results/runs/e5b-g4-B-r2.json` (raw files are gitignored: `results/raw/e5b-g4-B-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 200 | 1 / 5 / 16 | 11940 | 9 / 76 | 100.00 % | 27 | 6 | 17 | 0.81 | 2388 | 48 | yes |
| 1 | 400 | 1 / 7 / 20 | 24061 | 9 / 73 | 100.00 % | 34 | 7 | 30 | 1.18 | 4814 | 50 | yes |
| 2 | 600 | 2 / 29 / 52 | 35935 | 9 / 71 | 100.00 % | 43 | 9 | 43 | 1.57 | 7183 | 72 | yes |
| 3 | 800 | 3 / 74 / 117 | 47908 | 24 / 282 | 100.00 % | 48 | 9 | 55 | 1.77 | 9571 | 92 | yes |
| 4 | 1000 | 8 / 121 / 168 | 59495 | 21 / 192 | 100.00 % | 57 | 12 | 66 | 2.15 | 11898 | 99 | yes |
| 5 | 1200 | 27 / 175 / 263 | 71338 | 46 / 323 | 100.00 % | 63 | 12 | 77 | 2.41 | 14279 | 100 | yes |
| 6 | 1400 | 74 / 242 / 360 | 82505 | 107 / 468 | 100.00 % | 70 | 11 | 87 | 2.69 | 16567 | 246 | no: k6 CPU 87 % of its core (> 85 %) |
| 7 | 1600 | 184 / 423 / 555 | 91707 | 264 / 840 | 100.00 % | 74 | 9 | 94 | 2.85 | 18529 | 245 | no: k6 CPU 94 % of its core (> 85 %); CPU-oversubscribed (2.85 cores > 2.7) |

### e5b-g2-B-r2 (valid)
- ladder B, 2 gateway(s), LB hash, config `final`, rep 2; 2026-12-10T18:03:20Z; git 42823b1; k6 1.4.0
- k6: 8 steps x 200 editors, 45 s per step (ramp 10 s), 320 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 44.52 / 52.02
- audit: 320 documents, 1600 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 1000 editors (p99 280 ms); sustained editors (p99 <= 200 ms, valid): 800
- files: `results/runs/e5b-g2-B-r2.json` (raw files are gitignored: `results/raw/e5b-g2-B-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 200 | 1 / 7 / 26 | 11978 | 5 / 50 | 100.00 % | 37 | 8 | 17 | 0.68 | 2392 | 49 | yes |
| 1 | 400 | 1 / 14 / 37 | 24016 | 8 / 64 | 100.00 % | 51 | 11 | 30 | 1.02 | 4806 | 86 | yes |
| 2 | 600 | 2 / 39 / 66 | 36019 | 12 / 146 | 100.00 % | 62 | 15 | 43 | 1.29 | 7213 | 93 | yes |
| 3 | 800 | 4 / 92 / 156 | 47942 | 20 / 264 | 100.00 % | 76 | 22 | 55 | 1.60 | 9559 | 208 | yes |
| 4 | 1000 | 37 / 194 / 280 | 59503 | 67 / 494 | 100.00 % | 89 | 32 | 67 | 1.90 | 11897 | 244 | yes |
| 5 | 1200 | 168 / 458 / 576 | 70123 | 2717 / 15496 | 100.00 % | 95 | 46 | 76 | 2.03 | 14164 | 488 | yes |
| 6 | 1400 | 424 / 2955 / 4023 | 81071 | 9241 / 15210 | 100.00 % | 96 | 51 | 85 | 2.11 | 16840 | 1000 | yes |
| 7 | 1600 | 886 / 4224 / 5724 | 91413 | 9273 / 15221 | 89.43 % | 99 | 58 | 90 | 2.19 | 17345 | 1000 | no: k6 CPU 90 % of its core (> 85 %); ack ratio 89.43 % (< 99.9 %) |

### e5b-g1-B-r2 (valid)
- ladder B, 1 gateway(s), LB hash, config `final`, rep 2; 2026-12-10T18:09:47Z; git 42823b1; k6 1.4.0
- k6: 7 steps x 100 editors, 45 s per step (ramp 10 s), 140 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/2
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 45.95 / 46.71
- audit: 140 documents, 700 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 700 editors (p99 3292 ms); sustained editors (p99 <= 200 ms, valid): 600
- files: `results/runs/e5b-g1-B-r2.json` (raw files are gitignored: `results/raw/e5b-g1-B-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 5 / 29 | 11993 | 11 / 143 | 100.00 % | 37 | 9 | 11 | 0.39 | 1200 | 86 | yes |
| 1 | 200 | 1 / 8 / 31 | 23930 | 12 / 82 | 100.00 % | 49 | 9 | 19 | 0.56 | 2394 | 49 | yes |
| 2 | 300 | 1 / 26 / 71 | 35925 | 12 / 135 | 100.00 % | 64 | 14 | 27 | 0.74 | 3594 | 208 | yes |
| 3 | 400 | 2 / 52 / 118 | 47827 | 17 / 235 | 100.00 % | 75 | 23 | 34 | 0.89 | 4789 | 229 | yes |
| 4 | 500 | 6 / 107 / 190 | 59780 | 33 / 377 | 100.00 % | 86 | 33 | 41 | 1.03 | 5986 | 430 | yes |
| 5 | 600 | 36 / 130 / 165 | 72078 | 102 / 640 | 100.00 % | 96 | 50 | 47 | 1.15 | 7177 | 246 | yes |
| 6 | 700 | 190 / 2210 / 3292 | 82122 | 10555 / 14442 | 87.78 % | 100 | 64 | 54 | 1.22 | 6942 | 491 | no: ack ratio 87.78 % (< 99.9 %) |

### e5b-g1-B-r3 (valid)
- ladder B, 1 gateway(s), LB hash, config `final`, rep 3; 2026-12-10T18:15:22Z; git 42823b1; k6 1.4.0
- k6: 7 steps x 100 editors, 45 s per step (ramp 10 s), 140 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/2
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 44.65 / 60.91
- audit: 140 documents, 700 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 600 editors (p99 258 ms); sustained editors (p99 <= 200 ms, valid): 500
- files: `results/runs/e5b-g1-B-r3.json` (raw files are gitignored: `results/raw/e5b-g1-B-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 6 / 34 | 12042 | 8 / 80 | 100.00 % | 38 | 10 | 11 | 0.39 | 1205 | 86 | yes |
| 1 | 200 | 1 / 8 / 27 | 23987 | 21 / 154 | 100.00 % | 47 | 10 | 19 | 0.54 | 2399 | 49 | yes |
| 2 | 300 | 1 / 23 / 58 | 35856 | 15 / 118 | 100.00 % | 63 | 14 | 27 | 0.73 | 3580 | 93 | yes |
| 3 | 400 | 2 / 56 / 92 | 47979 | 24 / 303 | 100.00 % | 74 | 22 | 35 | 0.88 | 4798 | 98 | yes |
| 4 | 500 | 7 / 98 / 147 | 59693 | 40 / 361 | 100.00 % | 86 | 32 | 41 | 1.02 | 5980 | 208 | yes |
| 5 | 600 | 65 / 209 / 258 | 71621 | 200 / 691 | 100.00 % | 98 | 59 | 48 | 1.17 | 7180 | 433 | yes |
| 6 | 700 | 313 / 3031 / 3905 | 78780 | 11934 / 14783 | 86.81 % | 98 | 63 | 53 | 1.20 | 7455 | 1000 | no: ack ratio 86.81 % (< 99.9 %) |

### e5b-g2-B-r3 (valid)
- ladder B, 2 gateway(s), LB hash, config `final`, rep 3; 2026-12-10T18:21:18Z; git 42823b1; k6 1.4.0
- k6: 8 steps x 200 editors, 45 s per step (ramp 10 s), 320 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 58.2 / 56.62
- audit: 320 documents, 1600 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 1000 editors (p99 268 ms); sustained editors (p99 <= 200 ms, valid): 800
- files: `results/runs/e5b-g2-B-r3.json` (raw files are gitignored: `results/raw/e5b-g2-B-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 200 | 1 / 8 / 22 | 12046 | 30 / 180 | 100.00 % | 36 | 8 | 18 | 0.64 | 2406 | 72 | yes |
| 1 | 400 | 2 / 18 / 42 | 23947 | 26 / 179 | 100.00 % | 48 | 9 | 32 | 0.96 | 4789 | 86 | yes |
| 2 | 600 | 2 / 44 / 82 | 35984 | 41 / 305 | 100.00 % | 58 | 13 | 43 | 1.21 | 7199 | 86 | yes |
| 3 | 800 | 5 / 103 / 149 | 47923 | 58 / 479 | 100.00 % | 72 | 21 | 55 | 1.53 | 9583 | 230 | yes |
| 4 | 1000 | 49 / 201 / 268 | 59452 | 104 / 721 | 100.00 % | 87 | 36 | 67 | 1.85 | 11896 | 245 | yes |
| 5 | 1200 | 173 / 484 / 1514 | 66986 | 5093 / 16758 | 100.00 % | 93 | 47 | 77 | 2.01 | 13342 | 482 | no: gateways report 525 connections (< 1200) |
| 6 | 1400 | 575 / 3354 / 4847 | 82738 | 9495 / 14966 | 100.00 % | 96 | 50 | 84 | 2.11 | 14956 | 1000 | no: gateways report 610 connections (< 1400) |
| 7 | 1600 | 814 / 4324 / 5976 | 86442 | 10573 / 15322 | 82.30 % | 95 | 48 | 88 | 2.13 | 17612 | 1000 | no: k6 CPU 88 % of its core (> 85 %); gateways report 715 connections (< 1600); ack ratio 82.30 % (< 99.9 %) |

### e5b-g4-B-r3 (valid)
- ladder B, 4 gateway(s), LB hash, config `final`, rep 3; 2026-12-10T18:28:06Z; git 42823b1; k6 1.4.0
- k6: 8 steps x 200 editors, 45 s per step (ramp 10 s), 320 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 55.47 / 60.21
- audit: 320 documents, 1600 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 1200 editors (p99 274 ms); sustained editors (p99 <= 200 ms, valid): 1000
- files: `results/runs/e5b-g4-B-r3.json` (raw files are gitignored: `results/raw/e5b-g4-B-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 200 | 1 / 6 / 17 | 11958 | 13 / 79 | 100.00 % | 26 | 6 | 17 | 0.78 | 2395 | 72 | yes |
| 1 | 400 | 1 / 9 / 27 | 23905 | 16 / 128 | 100.00 % | 33 | 7 | 30 | 1.13 | 4786 | 48 | yes |
| 2 | 600 | 2 / 41 / 71 | 35870 | 22 / 269 | 100.00 % | 40 | 7 | 43 | 1.44 | 7182 | 50 | yes |
| 3 | 800 | 3 / 80 / 124 | 47653 | 30 / 301 | 100.00 % | 48 | 9 | 55 | 1.76 | 9553 | 81 | yes |
| 4 | 1000 | 9 / 132 / 173 | 59108 | 45 / 270 | 100.00 % | 56 | 11 | 67 | 2.09 | 11905 | 166 | yes |
| 5 | 1200 | 36 / 194 / 274 | 71263 | 102 / 596 | 100.00 % | 62 | 13 | 78 | 2.36 | 14255 | 167 | yes |
| 6 | 1400 | 92 / 275 / 371 | 82182 | 181 / 610 | 100.00 % | 69 | 11 | 88 | 2.64 | 16542 | 229 | no: k6 CPU 88 % of its core (> 85 %) |
| 7 | 1600 | 228 / 584 / 751 | 91542 | 317 / 871 | 100.00 % | 73 | 8 | 92 | 2.81 | 18455 | 250 | no: k6 CPU 92 % of its core (> 85 %); CPU-oversubscribed (2.81 cores > 2.7) |

### e5x-g1-A-r1 (valid)
- ladder A, 1 gateway(s), LB hash, config `final`, rep 1; 2026-12-10T18:35:03Z; git 42823b1; k6 1.4.0
- k6: 12 steps x 50 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/2
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 52.17 / 36.96
- audit: 50 documents, 600 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 500 editors (p99 2935 ms); sustained editors (p99 <= 200 ms, valid): 450
- files: `results/runs/e5x-g1-A-r1.json` (raw files are gitignored: `results/raw/e5x-g1-A-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 50 | 0 / 0 / 0 | 0 | 20 / 114 | 100.00 % | 26 | 7 | 4 | 0.22 | 200 | 47 | no: only 0 latency samples (< 5000) |
| 1 | 100 | 1 / 4 / 14 | 2969 | 17 / 157 | 100.00 % | 30 | 7 | 8 | 0.30 | 594 | 48 | no: only 2969 latency samples (< 5000) |
| 2 | 150 | 1 / 10 / 35 | 9023 | 19 / 96 | 100.00 % | 42 | 12 | 13 | 0.43 | 1203 | 93 | yes |
| 3 | 200 | 1 / 7 / 20 | 18000 | 18 / 136 | 100.00 % | 48 | 10 | 18 | 0.53 | 2000 | 48 | yes |
| 4 | 250 | 1 / 22 / 60 | 29892 | 25 / 222 | 100.00 % | 59 | 16 | 25 | 0.67 | 2989 | 97 | yes |
| 5 | 300 | 2 / 32 / 56 | 44869 | 19 / 124 | 100.00 % | 68 | 20 | 31 | 0.81 | 4187 | 93 | yes |
| 6 | 350 | 2 / 55 / 108 | 63020 | 24 / 219 | 100.00 % | 74 | 20 | 40 | 0.95 | 5598 | 208 | yes |
| 7 | 400 | 7 / 88 / 133 | 83803 | 30 / 317 | 100.00 % | 86 | 37 | 47 | 1.12 | 7185 | 230 | yes |
| 8 | 450 | 33 / 151 / 193 | 107668 | 103 / 749 | 100.00 % | 94 | 51 | 55 | 1.27 | 8970 | 246 | yes |
| 9 | 500 | 286 / 825 / 2935 | 122744 | 17680 / 23295 | 100.00 % | 97 | 61 | 60 | 1.32 | 9797 | 963 | yes |
| 10 | 550 | 3999 / 9183 / 11840 | 159794 | 18520 / 28040 | 100.00 % | 98 | 62 | 63 | 1.32 | 12591 | 1000 | yes |
| 11 | 600 | 7592 / 14765 / 16839 | 171791 | 20945 / 29928 | 40.15 % | 99 | 58 | 71 | 1.42 | 13476 | 1000 | no: ack ratio 40.15 % (< 99.9 %) |

### e5x-g1-A-r2 (valid)
- ladder A, 1 gateway(s), LB hash, config `final`, rep 2; 2026-12-10T18:44:32Z; git 42823b1; k6 1.4.0
- k6: 12 steps x 50 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/2
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 38.97 / 38.95
- audit: 50 documents, 600 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 400 editors (p99 272 ms); sustained editors (p99 <= 200 ms, valid): 350
- files: `results/runs/e5x-g1-A-r2.json` (raw files are gitignored: `results/raw/e5x-g1-A-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 50 | 0 / 0 / 0 | 0 | 14 / 179 | 100.00 % | 25 | 6 | 4 | 0.22 | 200 | 86 | no: only 0 latency samples (< 5000) |
| 1 | 100 | 1 / 4 / 12 | 2989 | 22 / 118 | 100.00 % | 30 | 6 | 9 | 0.31 | 597 | 47 | no: only 2989 latency samples (< 5000) |
| 2 | 150 | 1 / 12 / 30 | 8988 | 19 / 100 | 100.00 % | 42 | 9 | 13 | 0.43 | 1197 | 86 | yes |
| 3 | 200 | 1 / 11 / 53 | 17938 | 15 / 110 | 100.00 % | 48 | 11 | 18 | 0.53 | 1991 | 96 | yes |
| 4 | 250 | 1 / 17 / 49 | 29920 | 23 / 133 | 100.00 % | 57 | 13 | 25 | 0.65 | 2990 | 208 | yes |
| 5 | 300 | 2 / 35 / 64 | 44967 | 24 / 178 | 100.00 % | 68 | 21 | 32 | 0.81 | 4191 | 93 | yes |
| 6 | 350 | 2 / 59 / 124 | 62936 | 23 / 258 | 100.00 % | 76 | 26 | 41 | 0.97 | 5593 | 236 | yes |
| 7 | 400 | 22 / 150 / 272 | 83445 | 84 / 808 | 100.00 % | 93 | 40 | 52 | 1.20 | 7155 | 243 | yes |
| 8 | 450 | 41 / 167 / 235 | 107887 | 147 / 1017 | 100.00 % | 95 | 52 | 56 | 1.28 | 8999 | 244 | yes |
| 9 | 500 | 274 / 548 / 764 | 122841 | 17142 / 22467 | 100.00 % | 98 | 60 | 62 | 1.35 | 10322 | 940 | yes |
| 10 | 550 | 3564 / 7584 / 10149 | 150391 | 19555 / 28623 | 100.00 % | 97 | 54 | 64 | 1.32 | 11450 | 1000 | yes |
| 11 | 600 | 7955 / 14440 / 16154 | 168510 | 21083 / 28787 | 43.43 % | 97 | 60 | 65 | 1.35 | 13317 | 1000 | no: ack ratio 43.43 % (< 99.9 %) |

### e5x-g1-A-r3 (valid)
- ladder A, 1 gateway(s), LB hash, config `final`, rep 3; 2026-12-10T18:54:05Z; git 42823b1; k6 1.4.0
- k6: 12 steps x 50 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/2
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 38.35 / 36.3
- audit: 50 documents, 600 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 450 editors (p99 203 ms); sustained editors (p99 <= 200 ms, valid): 400
- note: after the knee only: 7 websocket errors (> 0.1 % of 600 editors); 7 sockets closed before the end (an overloaded gateway was marked down by the load balancer health check; the steps below the knee are unaffected)
- files: `results/runs/e5x-g1-A-r3.json` (raw files are gitignored: `results/raw/e5x-g1-A-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 50 | 0 / 0 / 0 | 0 | 18 / 138 | 100.00 % | 25 | 7 | 4 | 0.22 | 200 | 43 | no: only 0 latency samples (< 5000) |
| 1 | 100 | 1 / 4 / 15 | 2992 | 13 / 61 | 100.00 % | 31 | 7 | 8 | 0.32 | 597 | 47 | no: only 2992 latency samples (< 5000) |
| 2 | 150 | 1 / 11 / 35 | 8982 | 19 / 148 | 100.00 % | 41 | 11 | 12 | 0.41 | 1199 | 97 | yes |
| 3 | 200 | 1 / 9 / 27 | 18110 | 15 / 74 | 100.00 % | 48 | 9 | 18 | 0.53 | 2011 | 48 | yes |
| 4 | 250 | 1 / 15 / 34 | 29934 | 21 / 285 | 100.00 % | 55 | 13 | 23 | 0.63 | 2992 | 49 | yes |
| 5 | 300 | 1 / 36 / 85 | 44854 | 29 / 232 | 100.00 % | 65 | 19 | 31 | 0.77 | 4181 | 208 | yes |
| 6 | 350 | 2 / 47 / 100 | 63146 | 22 / 194 | 100.00 % | 74 | 23 | 40 | 0.95 | 5618 | 208 | yes |
| 7 | 400 | 10 / 117 / 166 | 84027 | 57 / 700 | 100.00 % | 87 | 37 | 48 | 1.13 | 7190 | 242 | yes |
| 8 | 450 | 37 / 148 / 203 | 107843 | 108 / 739 | 100.00 % | 95 | 53 | 55 | 1.27 | 8988 | 244 | yes |
| 9 | 500 | 298 / 2335 / 4443 | 119384 | 18043 / 22736 | 100.00 % | 96 | 58 | 58 | 1.28 | 9207 | 963 | yes |
| 10 | 550 | 4460 / 10303 / 13025 | 146997 | 20269 / 29030 | 100.00 % | 92 | 56 | 59 | 1.25 | 9790 | 1000 | yes |
| 11 | 600 | 8690 / 15265 / 17220 | 171819 | 22903 / 29650 | 35.19 % | 100 | 59 | 68 | 1.39 | 13489 | 1000 | no: gateways report 593 connections (< 600); ack ratio 35.19 % (< 99.9 %) |

### e5r-g1-B-r1 (valid)
- ladder B, 1 gateway(s), LB rr, config `baseline-recheck`, rep 1; 2026-12-10T19:03:40Z; git 42823b1; k6 1.4.0
- k6: 7 steps x 100 editors, 45 s per step (ramp 10 s), 140 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/2
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 34.01 / 30.44
- audit: 140 documents, 700 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 600 editors (p99 210 ms); sustained editors (p99 <= 200 ms, valid): 500
- files: `results/runs/e5r-g1-B-r1.json` (raw files are gitignored: `results/raw/e5r-g1-B-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 5 / 17 | 11955 | 6 / 61 | 100.00 % | 37 | 9 | 11 | 0.39 | 1195 | 48 | yes |
| 1 | 200 | 1 / 9 / 29 | 23949 | 5 / 56 | 100.00 % | 50 | 11 | 19 | 0.58 | 2394 | 48 | yes |
| 2 | 300 | 1 / 26 / 96 | 36011 | 8 / 173 | 100.00 % | 62 | 15 | 26 | 0.73 | 3598 | 87 | yes |
| 3 | 400 | 2 / 58 / 98 | 47848 | 9 / 200 | 100.00 % | 76 | 22 | 34 | 0.91 | 4784 | 98 | yes |
| 4 | 500 | 4 / 83 / 126 | 59764 | 12 / 265 | 100.00 % | 88 | 34 | 40 | 1.05 | 5981 | 236 | yes |
| 5 | 600 | 32 / 126 / 210 | 71938 | 80 / 640 | 100.00 % | 97 | 57 | 47 | 1.16 | 7192 | 246 | yes |
| 6 | 700 | 226 / 1883 / 2693 | 81249 | 11146 / 14528 | 87.51 % | 99 | 69 | 54 | 1.22 | 8227 | 1000 | no: ack ratio 87.51 % (< 99.9 %) |

### e5r-g1-B-r2 (valid)
- ladder B, 1 gateway(s), LB rr, config `baseline-recheck`, rep 2; 2026-12-10T19:09:14Z; git 42823b1; k6 1.4.0
- k6: 7 steps x 100 editors, 45 s per step (ramp 10 s), 140 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/2
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 31.04 / 41.77
- audit: 140 documents, 700 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 600 editors (p99 238 ms); sustained editors (p99 <= 200 ms, valid): 500
- files: `results/runs/e5r-g1-B-r2.json` (raw files are gitignored: `results/raw/e5r-g1-B-r2/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 6 / 21 | 12030 | 6 / 58 | 100.00 % | 39 | 9 | 11 | 0.41 | 1205 | 47 | yes |
| 1 | 200 | 1 / 10 / 34 | 24038 | 6 / 61 | 100.00 % | 52 | 10 | 19 | 0.60 | 2404 | 93 | yes |
| 2 | 300 | 1 / 25 / 51 | 35917 | 7 / 96 | 100.00 % | 65 | 16 | 27 | 0.76 | 3592 | 93 | yes |
| 3 | 400 | 2 / 53 / 91 | 47955 | 11 / 178 | 100.00 % | 77 | 23 | 34 | 0.91 | 4790 | 229 | yes |
| 4 | 500 | 6 / 79 / 116 | 59698 | 19 / 259 | 100.00 % | 90 | 39 | 41 | 1.06 | 5971 | 236 | yes |
| 5 | 600 | 59 / 196 / 238 | 71910 | 167 / 962 | 100.00 % | 98 | 58 | 48 | 1.17 | 7175 | 430 | yes |
| 6 | 700 | 239 / 2146 / 3060 | 83162 | 11040 / 14829 | 86.37 % | 99 | 66 | 54 | 1.23 | 8572 | 1000 | no: ack ratio 86.37 % (< 99.9 %) |

### e5r-g1-B-r3 (valid)
- ladder B, 1 gateway(s), LB rr, config `baseline-recheck`, rep 3; 2026-12-10T19:14:47Z; git 42823b1; k6 1.4.0
- k6: 7 steps x 100 editors, 45 s per step (ramp 10 s), 140 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/2
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 42.11 / 44.41
- audit: 140 documents, 700 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 600 editors (p99 209 ms); sustained editors (p99 <= 200 ms, valid): 500
- files: `results/runs/e5r-g1-B-r3.json` (raw files are gitignored: `results/raw/e5r-g1-B-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 5 / 20 | 11944 | 9 / 82 | 100.00 % | 37 | 9 | 11 | 0.39 | 1200 | 86 | yes |
| 1 | 200 | 1 / 7 / 30 | 23953 | 9 / 100 | 100.00 % | 49 | 10 | 19 | 0.56 | 2394 | 49 | yes |
| 2 | 300 | 1 / 26 / 68 | 36041 | 19 / 170 | 100.00 % | 62 | 15 | 27 | 0.72 | 3608 | 93 | yes |
| 3 | 400 | 2 / 51 / 88 | 48026 | 18 / 203 | 100.00 % | 75 | 20 | 34 | 0.89 | 4795 | 208 | yes |
| 4 | 500 | 8 / 94 / 151 | 59957 | 28 / 323 | 100.00 % | 89 | 32 | 42 | 1.06 | 5994 | 240 | yes |
| 5 | 600 | 52 / 155 / 209 | 71592 | 182 / 736 | 100.00 % | 98 | 59 | 48 | 1.17 | 7178 | 246 | yes |
| 6 | 700 | 279 / 2487 / 3436 | 78514 | 10895 / 14589 | 95.36 % | 98 | 60 | 54 | 1.21 | 7818 | 1000 | no: ack ratio 95.36 % (< 99.9 %) |

### e5a-g4-A-r3 (valid)
- ladder A, 4 gateway(s), LB hash, config `final`, rep 3; 2026-12-10T19:20:59Z; git 42823b1; k6 1.4.0
- k6: 8 steps x 100 editors, 45 s per step (ramp 10 s), 50 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/4
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 41.66 / 54.41
- audit: 50 documents, 800 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 700 editors (p99 293 ms); sustained editors (p99 <= 200 ms, valid): 600
- files: `results/runs/e5a-g4-A-r3.json` (raw files are gitignored: `results/raw/e5a-g4-A-r3/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 4 / 7 | 1496 | 9 / 117 | 100.00 % | 20 | 4 | 9 | 0.54 | 598 | 44 | no: only 1496 latency samples (< 5000) |
| 1 | 200 | 1 / 5 / 17 | 8983 | 15 / 213 | 100.00 % | 24 | 5 | 17 | 0.75 | 1995 | 81 | yes |
| 2 | 300 | 2 / 12 / 26 | 22443 | 18 / 77 | 100.00 % | 32 | 6 | 30 | 1.10 | 4184 | 50 | yes |
| 3 | 400 | 2 / 27 / 48 | 42001 | 19 / 123 | 100.00 % | 36 | 7 | 44 | 1.40 | 7211 | 81 | yes |
| 4 | 500 | 6 / 53 / 79 | 67194 | 28 / 174 | 100.00 % | 44 | 8 | 60 | 1.80 | 10953 | 82 | yes |
| 5 | 600 | 17 / 83 / 130 | 98256 | 34 / 214 | 100.00 % | 52 | 9 | 76 | 2.22 | 15505 | 194 | yes |
| 6 | 700 | 52 / 200 / 293 | 134959 | 73 / 388 | 100.00 % | 60 | 7 | 88 | 2.58 | 20780 | 222 | no: k6 CPU 88 % of its core (> 85 %) |
| 7 | 800 | 139 / 325 / 463 | 176295 | 186 / 1656 | 100.00 % | 67 | 6 | 95 | 2.86 | 26760 | 249 | no: k6 CPU 95 % of its core (> 85 %); CPU-oversubscribed (2.86 cores > 2.7) |

### e5b-g1-B-r1 (valid)
- ladder B, 1 gateway(s), LB hash, config `final`, rep 1; 2026-12-10T19:27:27Z; git 42823b1; k6 1.4.0
- k6: 7 steps x 100 editors, 45 s per step (ramp 10 s), 140 documents, 20 editors per VU, 2 Hz open loop, latency sample 1/2
- caps: gateway 4000/10000 us CFS (0.4 vCPU), 512 MiB, cpuset 19,20; k6 cpuset 21; gateway flags: none (baseline)
- host load average (1 min) at start / end: 54.86 / 45.75
- audit: 140 documents, 700 editors' acknowledged prefixes checked, **0 missing**
- result: knee at 600 editors (p99 357 ms); sustained editors (p99 <= 200 ms, valid): 500
- files: `results/runs/e5b-g1-B-r1.json` (raw files are gitignored: `results/raw/e5b-g1-B-r1/`)

| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 0 | 100 | 1 / 6 / 23 | 11925 | 7 / 100 | 100.00 % | 40 | 8 | 11 | 0.41 | 1194 | 48 | yes |
| 1 | 200 | 1 / 10 / 33 | 23894 | 9 / 69 | 100.00 % | 50 | 9 | 19 | 0.58 | 2395 | 86 | yes |
| 2 | 300 | 1 / 23 / 53 | 35944 | 8 / 98 | 100.00 % | 68 | 15 | 28 | 0.79 | 3593 | 93 | yes |
| 3 | 400 | 3 / 82 / 196 | 47874 | 16 / 393 | 100.00 % | 82 | 26 | 37 | 0.97 | 4782 | 240 | yes |
| 4 | 500 | 20 / 122 / 177 | 59959 | 44 / 432 | 100.00 % | 95 | 43 | 45 | 1.13 | 5998 | 430 | yes |
| 5 | 600 | 119 / 282 / 357 | 71290 | 1965 / 6944 | 100.00 % | 99 | 66 | 51 | 1.19 | 7171 | 466 | yes |
| 6 | 700 | 775 / 3131 / 4030 | 82715 | 11971 / 15953 | 79.91 % | 99 | 61 | 56 | 1.24 | 8358 | 1000 | no: ack ratio 79.91 % (< 99.9 %) |
