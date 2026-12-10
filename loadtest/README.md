# Load tests (k6)

Everything here runs against the compose stack; nothing needs a local k6 (the `grafana/k6:1.4.0` image is used).

```
scripts/up.sh <gateways 1|2|4> <rr|hash>          # stack without Grafana/Jaeger (they share a core with k6)
scripts/run-ladder.sh <run-id> <A|B> [VAR=VALUE ...]   # one ladder: samplers, k6, audit, summary, LOADTEST.md entry
PYTHONNOUSERSITE=1 ~/miniconda3/envs/swecy/bin/python scripts/plot_capacity.py   # results/capacity.csv -> results/capacity_p99.png
```

`run-ladder.sh` empties the tables and restarts the gateways first (set `NO_RESET=1` to keep them), starts `scripts/sample-cgroups.sh`
(1 s CPU/memory of every project container from the host cgroup files, 5 s Redis publish and Postgres commit counters), runs k6 in
a container pinned to core 21, runs the acknowledged-edit audit (`scripts/verify.ts`) over the `ACKED` lines k6 logged, and calls
`scripts/summarize-run.ts`, which appends to `results/capacity.csv`, writes `results/runs/<run>.json` and adds a LOADTEST.md entry.

## What one run does (`loadtest/k6/editors.js`)

- Editor model: connect to document `doc(i)`, then append the token `<13-digit ms>:<editor>;` to the document every 0.5 s
  (jittered +-50 %, open loop: the timer fires whether or not the previous ack came back, so a slow server cannot slow the offered
  load down). Every editor decodes the updates it receives and records `now - timestamp inside the token` as sync latency.
- Ladder A: `DOCS` documents (default 50), editor `e` goes to document `e mod DOCS`; editors per document grow with the steps.
  Ladder B: `EDITORS_PER_DOC` (default 5) editors per document; documents grow with the steps.
- A step adds `STEP_EDITORS` editors, spread over `RAMP_S` seconds, and lasts `STEP_S`; samples count only in the window that
  starts `RAMP_S + 5` s into the step. Editors stay connected to the end.
- One VU hosts `EDITORS_PER_VU` editors (default 20). `LATENCY_SAMPLE_EVERY=n` decodes only every n-th received update (when k6
  itself is the bottleneck). `AWARENESS=1` adds a cursor update every 5 s per editor.

## Variables

`STEPS` (8), `STEP_EDITORS` (50), `STEP_S` (45), `RAMP_S` (10), `DOCS` (50), `EDITORS_PER_DOC` (5), `EDITORS_PER_VU` (20), `EDIT_HZ` (2),
`LATENCY_SAMPLE_EVERY` (1), `AWARENESS` (0). Environment of `run-ladder.sh`: `REP`, `CONFIG` (label stored with the run), `NO_RESET`.

## Validity (a run or step that fails any of these is kept in LOADTEST.md and marked invalid)

k6 CPU <= 85 % of its core in the window; all editors of the step connected; >= 5,000 latency samples; ack ratio >= 99.9 %;
total CPU of all project containers <= 2.7 cores; audit shows 0 missing acknowledged items; no decode errors; websocket errors
<= 0.1 % of editors. Host load average is recorded at start and end of every run.
