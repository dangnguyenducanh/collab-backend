# LOADTEST

One entry per load-test run, valid or not, in the order the runs were made. Method: SPEC.md section 9; harness: `scripts/run-ladder.sh`.
All numbers are from one shared 3-core host (cores 19-21) whose load average from other users is far above 1, with the load generator on the same host:
they show how this system behaves under those conditions, not what a dedicated machine would do. Sync latency is measured end to end by k6 (timestamp
inside the token written by editor A, compared at editor B in the same k6 process; 1 ms resolution).

## E0 conclusion (calibration, 2026-12-10)

Six calibration ladders (30 s steps, 15 s windows, config `calib`) decided the harness settings; the entries are below with the other runs.
- **Gateway quota stays 0.4 vCPU (4000 us per 10 ms).** Four gateways at 0.3 vCPU (`e0-g4-q3000-s4-B`) and 0.25 vCPU (`e0-g4-q2500-s4-B`) reached a sustained 400 editors, the same as one node at 0.4 vCPU, while four nodes at 0.4 vCPU reached 800 (`e0-g4-q4000-s4-B`, k6 at 65 % of its core there). A lower quota does not make the generator less of a limit, it only makes the gateways weaker.
- **`LATENCY_SAMPLE_EVERY` 4 for the larger ladders.** The first calibration run decoded every update (`e0-g1-q4000-s1`): k6 used 86 % of its core at 500 editors; decoding every 4th update (`e0-g1-q4000-s4-A`) used 62 % at the same 500 editors, with the same gateway load. Low steps need enough samples (5,000 in the 30 s window), so the 1-gateway ladders sample every 2nd update and 2 and 4 gateways every 4th.
- **k6 is the limit of the 4-gateway ladders.** With one core for k6, it reaches 85 % of that core at about 1,100 editors in ladder B (about 14,000 messages/s through the gateways) and at about 500 in ladder A (every edit is delivered to 9 or more other editors). So a 4-node ladder A is generator-limited; the capacity table says so instead of claiming a knee that k6 caused.
- **Problem found by the first run, fixed:** HAProxy health checks (1 s timeout) failed on a gateway at its CPU quota, HAProxy marked the only server down and `shutdown-sessions` dropped all sockets (`e0-g1-q4000-s1`, INVALID, kept below). Fix: `timeout check 4s`, `fall 3` (DESIGN.md section 12).
- **Cheaper k6 hot path:** one pre-built tags object per step and a once-a-second flush of the received-frame counter (k6 CPU 86 % to 62 % together with sampling, same 500 editors).
- Steps for E1 and E2 (`scripts/e1e2.sh`): ladder A 1 gateway 8 steps of 50 editors (sample 1/2), 2 and 4 gateways 8 steps of 100 (sample 1/4); ladder B 1 gateway 7 steps of 100 (sample 1/2), 2 and 4 gateways 8 steps of 200 (sample 1/4); 45 s steps, 30 s window. Three repetitions each, node counts interleaved (up, down, up).
- Host: a reboot at 13:53 interrupted the calibration (the `q3000` run was repeated from scratch); load average at the start of runs was 30-65 in this window.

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
