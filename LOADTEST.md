# LOADTEST

One entry per load-test run, valid or not, in the order the runs were made. Method: SPEC.md section 9; harness: `scripts/run-ladder.sh`.
All numbers are from one shared 3-core host (cores 19-21) whose load average from other users is far above 1, with the load generator on the same host:
they show how this system behaves under those conditions, not what a dedicated machine would do. Sync latency is measured end to end by k6 (timestamp
inside the token written by editor A, compared at editor B in the same k6 process; 1 ms resolution).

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
