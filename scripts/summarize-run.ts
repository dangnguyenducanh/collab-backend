// Turns the raw files of one load run into: results/runs/<run>.json (committed summary), rows in results/capacity.csv,
// and one entry in LOADTEST.md. Usage: tsx scripts/summarize-run.ts <run-id>
//
// Inputs in results/raw/<run>/: run.json (written by run-ladder.sh), k6-summary.json, acked.log (START line),
// cgroups.csv + counters.csv (sample-cgroups.sh), verify.json (scripts/verify.ts). Prometheus is queried for
// the server-side numbers of each measurement window.
import fs from "node:fs";
import path from "node:path";

const run = process.argv[2];
if (!run) { console.error("usage: tsx scripts/summarize-run.ts <run-id>"); process.exit(2); }
const raw = path.join("results/raw", run);
const readJson = (f: string) => JSON.parse(fs.readFileSync(path.join(raw, f), "utf8"));
const meta = readJson("run.json");
const k6 = readJson("k6-summary.json");
const audit = fs.existsSync(path.join(raw, "verify.json")) ? readJson("verify.json") : null;
const PROM = process.env.PROM_URL ?? "http://127.0.0.1:18744";

const log = fs.readFileSync(path.join(raw, "acked.log"), "utf8");
const startMs = Number(/START (\d{13})/.exec(log)?.[1] ?? NaN);
if (!Number.isFinite(startMs)) throw new Error("no START line in acked.log");
const stepMs = k6.step_s * 1000;
const winStart = (s: number) => startMs + s * stepMs + (k6.ramp_s + 5) * 1000;
const winEnd = (s: number) => startMs + (s + 1) * stepMs;

// ---- cgroup samples ------------------------------------------------------------------------------------
interface Sample { ts: number; usage: number; thr: number; thrUs: number; mem: number }
const cg = new Map<string, Sample[]>();
for (const line of fs.readFileSync(path.join(raw, "cgroups.csv"), "utf8").split("\n").slice(1)) {
  const [ts, name, usage, thr, thrUs, mem] = line.split(",");
  if (!name) continue;
  const n = name.replace(/-run-[0-9a-f]+$/, "").replace(/^k6-.*/, "k6"); // k6 runs under a run-specific container name
  (cg.get(n) ?? cg.set(n, []).get(n)!).push({ ts: +ts, usage: +usage, thr: +thr, thrUs: +thrUs, mem: +mem });
}
/** cores used / throttled share / mean + max memory of one container within [a, b). */
function stats(name: string, a: number, b: number) {
  const xs = (cg.get(name) ?? []).filter((s) => s.ts >= a && s.ts < b);
  if (xs.length < 2) return null;
  const f = xs[0], l = xs[xs.length - 1];
  const dt = (l.ts - f.ts) * 1000; // usec
  return {
    cores: (l.usage - f.usage) / dt,
    throttledShare: (l.thrUs - f.thrUs) / dt, // fraction of wall time the container sat throttled (all its threads)
    memMeanMb: xs.reduce((s, x) => s + x.mem, 0) / xs.length / 1048576,
    memMaxMb: Math.max(...xs.map((x) => x.mem)) / 1048576,
  };
}
const names = [...cg.keys()];
const gws = names.filter((n) => /^gateway-\d+$/.test(n)).sort();
const infra = names.filter((n) => !gws.includes(n) && n !== "k6");
const quotaCores = meta.gateway_quota_us / meta.gateway_period_us;

// ---- counters (Redis publish calls, Postgres commits) ----------------------------------------------------
const counters = fs.readFileSync(path.join(raw, "counters.csv"), "utf8").split("\n").slice(1).filter(Boolean).map((l) => l.split(",").map(Number));
function rate(col: number, a: number, b: number) {
  const xs = counters.filter((r) => r[0] >= a - 5000 && r[0] <= b + 5000).sort((x, y) => x[0] - y[0]);
  if (xs.length < 2) return null;
  const f = xs[0], l = xs[xs.length - 1];
  return (l[col] - f[col]) / ((l[0] - f[0]) / 1000);
}

// ---- Prometheus (server-side numbers over each 30 s window) ----------------------------------------------
async function prom(query: string, atMs: number): Promise<number | null> {
  try {
    const r = await fetch(`${PROM}/api/v1/query?query=${encodeURIComponent(query)}&time=${atMs / 1000}`);
    const j = (await r.json()) as { data: { result: Array<{ value: [number, string] }> } };
    const v = j.data.result[0]?.value[1];
    return v === undefined || v === "NaN" ? null : Number(v);
  } catch { return null; }
}

const num = (x: number | null | undefined, d = 1) => (x === null || x === undefined ? null : +x.toFixed(d));
const ratio = (x: number | null | undefined) => (x === null || x === undefined ? null : +x.toFixed(4));
const rows: Array<Record<string, unknown>> = [];
const MIN_SAMPLES = 5000;

for (const st of k6.per_step as Array<Record<string, any>>) { // eslint-disable-line @typescript-eslint/no-explicit-any
  const a = winStart(st.step), b = winEnd(st.step), w = (b - a) / 1000;
  const win = `[${Math.round(w)}s]`;
  const gwStats = gws.map((g) => stats(g, a, b)).filter((x): x is NonNullable<typeof x> => x !== null);
  const k6s = stats("k6", a, b);
  const infraStats = Object.fromEntries(infra.map((n) => [n, stats(n, a, b)]));
  const totalCores = gwStats.reduce((s, x) => s + x.cores, 0) + (k6s?.cores ?? 0) + Object.values(infraStats).reduce((s, x) => s + (x?.cores ?? 0), 0);
  const meanGw = (f: (x: NonNullable<ReturnType<typeof stats>>) => number) => (gwStats.length ? gwStats.reduce((s, x) => s + f(x), 0) / gwStats.length : null);
  const server = {
    msgs_in_s: await prom(`sum(increase(collab_messages_total{dir="in"}${win}))/${w}`, b),
    msgs_out_s: await prom(`sum(increase(collab_messages_total{dir="out"}${win}))/${w}`, b),
    sync_p99_ms: await prom(`1000*histogram_quantile(0.99, sum by (le)(increase(collab_sync_latency_seconds_bucket${win})))`, b),
    ack_p99_ms: await prom(`1000*histogram_quantile(0.99, sum by (le)(increase(collab_ack_seconds_bucket${win})))`, b),
    loop_lag_p99_ms: await prom(`1000*histogram_quantile(0.99, sum by (le)(increase(collab_event_loop_lag_seconds_bucket${win})))`, b),
    batch_size_mean: await prom(`sum(increase(collab_persist_batch_size_sum${win}))/sum(increase(collab_persist_batch_size_count${win}))`, b),
    connections: await prom(`sum(collab_connections)`, b),
    bytes_out_s: await prom(`sum(increase(collab_bytes_total{dir="out"}${win}))/${w}`, b), // payload bytes before compression
  };
  const reasons: string[] = [];
  const syncN = st.sync?.count ?? 0;
  if (k6s && k6s.cores > 0.85) reasons.push(`k6 CPU ${(k6s.cores * 100).toFixed(0)} % of its core (> 85 %)`);
  if (!k6s) reasons.push("no k6 CPU sample");
  if (totalCores > 2.7) reasons.push(`CPU-oversubscribed (${totalCores.toFixed(2)} cores > 2.7)`);
  const expected = st.editors;
  const hello = (k6.per_step as Array<Record<string, any>>).filter((x) => x.step <= st.step).reduce((s, x) => s + x.editors_hello, 0); // eslint-disable-line @typescript-eslint/no-explicit-any
  if (hello < expected) reasons.push(`only ${hello}/${expected} editors connected`);
  if (server.connections !== null && server.connections < expected * 0.99) reasons.push(`gateways report ${server.connections} connections (< ${expected})`);
  if (syncN < MIN_SAMPLES) reasons.push(`only ${syncN} latency samples (< ${MIN_SAMPLES})`);
  if (st.ack_ratio !== null && st.ack_ratio < 0.999) reasons.push(`ack ratio ${(st.ack_ratio * 100).toFixed(2)} % (< 99.9 %)`);
  rows.push({
    run, step: st.step, editors: st.editors, docs: k6.docs,
    sync_samples: syncN, sync_p50_ms: num(st.sync?.p50), sync_p95_ms: num(st.sync?.p95), sync_p99_ms: num(st.sync?.p99), sync_max_ms: num(st.sync?.max),
    ack_p50_ms: num(st.ack?.p50), ack_p99_ms: num(st.ack?.p99), ack_ratio: ratio(st.ack_ratio),
    gw_msgs_in_s: num(server.msgs_in_s, 0), gw_msgs_out_s: num(server.msgs_out_s, 0),
    gw_cpu_pct_of_quota: num(meanGw((x) => (x.cores / quotaCores) * 100), 0),
    gw_throttled_pct: num(meanGw((x) => x.throttledShare * 100), 0),
    gw_rss_mb: num(meanGw((x) => x.memMeanMb), 0),
    pg_cpu_pct: num((infraStats["postgres-1"]?.cores ?? NaN) * 100, 0), redis_cpu_pct: num((infraStats["redis-1"]?.cores ?? NaN) * 100, 0),
    haproxy_cpu_pct: num((infraStats["haproxy-1"]?.cores ?? NaN) * 100, 0), prometheus_cpu_pct: num((infraStats["prometheus-1"]?.cores ?? NaN) * 100, 0),
    k6_cpu_pct: num((k6s?.cores ?? NaN) * 100, 0), total_cores: num(totalCores, 2),
    redis_publish_s: num(rate(1, a, b), 0), pg_commits_s: num(rate(3, a, b), 0),
    server_sync_p99_ms: num(server.sync_p99_ms), server_ack_p99_ms: num(server.ack_p99_ms), loop_lag_p99_ms: num(server.loop_lag_p99_ms),
    batch_size_mean: num(server.batch_size_mean, 1), gw_connections: num(server.connections, 0), gw_bytes_out_s: num(server.bytes_out_s, 0),
    step_valid: reasons.length === 0, step_notes: reasons.join("; "),
  });
}

// ---- run level ------------------------------------------------------------------------------------------
// Fatal: the acknowledged-edit audit or the decoder failed. Socket trouble (errors, early closes, editors that never
// connected) only invalidates the run when it hit a step BEFORE the knee; past the knee an overloaded gateway may be
// evicted by the load balancer's health check (LOADTEST.md E1 e1-g2-A-r1), which the step table already shows and which
// must not turn the valid steps below the knee hollow. Such a run is kept as valid with the socket notes listed.
const runNotes: string[] = [];
const socketNotes: string[] = [];
if (!audit) runNotes.push("no audit result");
else if (audit.missing !== 0) runNotes.push(`AUDIT FAILED: ${audit.missing} acknowledged items missing`);
if (k6.totals.decode_errors !== 0) runNotes.push(`${k6.totals.decode_errors} decode errors`);
const maxEditors = k6.steps * k6.step_editors;
if (k6.totals.ws_errors > 0.001 * maxEditors) socketNotes.push(`${k6.totals.ws_errors} websocket errors (> 0.1 % of ${maxEditors} editors)`);
if (k6.totals.ws_early_closes > 0) socketNotes.push(`${k6.totals.ws_early_closes} sockets closed before the end`);
if (k6.totals.editors_hello_total < maxEditors) socketNotes.push(`only ${k6.totals.editors_hello_total}/${maxEditors} editors ever connected`);
// Knee (9.4): first step whose p99 > 200 ms. Sustained = editors at the last valid step before it with p99 <= 200.
const LIMIT = 200;
const kneeRow = rows.find((r) => (r.sync_p99_ms as number | null) !== null && (r.sync_p99_ms as number) > LIMIT);
let sustained: number | null = null;
for (const r of rows) {
  if (kneeRow && (r.step as number) >= (kneeRow.step as number)) break;
  if (r.step_valid && (r.sync_p99_ms as number | null) !== null && (r.sync_p99_ms as number) <= LIMIT) sustained = r.editors as number;
}
const limited = !kneeRow;
const preKnee = rows.filter((r) => !kneeRow || (r.step as number) < (kneeRow.step as number));
const connTrouble = preKnee.some((r) => /connected|connections|ack ratio/.test(String(r.step_notes)));
let socketNote = "";
if (socketNotes.length) {
  if (connTrouble || limited) runNotes.push(...socketNotes);
  else socketNote = `after the knee only: ${socketNotes.join("; ")}`;
}
const runValid = runNotes.length === 0;
for (const r of rows) Object.assign(r, { run_valid: runValid });

const summary = {
  ...meta, start_ms: startMs, ended: new Date().toISOString(),
  k6: { steps: k6.steps, step_editors: k6.step_editors, step_s: k6.step_s, ramp_s: k6.ramp_s, vus: k6.vus, editors_per_vu: k6.editors_per_vu, edit_hz: k6.edit_hz, latency_sample_every: k6.latency_sample_every, docs: k6.docs, totals: k6.totals },
  audit, run_valid: runValid, run_notes: runNotes, socket_note: socketNote,
  knee_editors: kneeRow ? kneeRow.editors : null, sustained_editors: sustained, ladder_limited: limited,
  steps: rows,
};
fs.mkdirSync("results/runs", { recursive: true });
fs.writeFileSync(`results/runs/${run}.json`, JSON.stringify(summary, null, 1) + "\n");

// ---- results/capacity.csv ----------------------------------------------------------------------------------
const cols = ["run", "date", "git_sha", "config", "ladder", "gateways", "rep", "step", "editors", "docs", "sync_samples", "sync_p50_ms", "sync_p95_ms", "sync_p99_ms", "sync_max_ms",
  "ack_p50_ms", "ack_p99_ms", "ack_ratio", "gw_msgs_in_s", "gw_msgs_out_s", "gw_cpu_pct_of_quota", "gw_throttled_pct", "gw_rss_mb", "pg_cpu_pct", "redis_cpu_pct", "haproxy_cpu_pct",
  "prometheus_cpu_pct", "k6_cpu_pct", "total_cores", "redis_publish_s", "pg_commits_s", "server_sync_p99_ms", "server_ack_p99_ms", "loop_lag_p99_ms", "batch_size_mean", "gw_connections",
  "load_start", "load_end", "audit_missing", "step_valid", "run_valid", "knee_editors", "sustained_editors", "step_notes"];
const csvPath = "results/capacity.csv";
const existing = fs.existsSync(csvPath) ? fs.readFileSync(csvPath, "utf8").split("\n").filter((l) => l && !l.startsWith(`${run},`)) : [cols.join(",")];
const esc = (v: unknown) => { const s = v === null || v === undefined ? "" : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
for (const r of rows) {
  const full: Record<string, unknown> = {
    ...r, date: meta.date, git_sha: meta.git_sha, config: meta.config_name, ladder: meta.ladder, gateways: meta.gateways, rep: meta.rep,
    load_start: meta.load_start, load_end: meta.load_end, audit_missing: audit?.missing ?? "", knee_editors: summary.knee_editors, sustained_editors: summary.sustained_editors,
  };
  existing.push(cols.map((c) => esc(full[c])).join(","));
}
fs.writeFileSync(csvPath, existing.join("\n") + "\n");

// ---- LOADTEST.md entry (replaced if the run id already has one) ---------------------------------------------------
const f = (x: unknown, d = 0) => (x === null || x === undefined || x === "" ? "-" : typeof x === "number" ? (d ? x.toFixed(d) : String(Math.round(x))) : String(x));
const table = [
  "| step | editors | sync p50 / p95 / p99 ms | samples | ack p50 / p99 ms | ack ratio | gw CPU % of quota | gw throttled % | k6 CPU % | total cores | msgs in+out /s | loop lag p99 ms | valid |",
  "|---|---|---|---|---|---|---|---|---|---|---|---|---|",
  ...rows.map((r) => `| ${r.step} | ${r.editors} | ${f(r.sync_p50_ms)} / ${f(r.sync_p95_ms)} / ${f(r.sync_p99_ms)} | ${r.sync_samples} | ${f(r.ack_p50_ms)} / ${f(r.ack_p99_ms)} | ${f(r.ack_ratio === null ? null : (r.ack_ratio as number) * 100, 2)} % | ${f(r.gw_cpu_pct_of_quota)} | ${f(r.gw_throttled_pct)} | ${f(r.k6_cpu_pct)} | ${f(r.total_cores, 2)} | ${f((r.gw_msgs_in_s as number) + (r.gw_msgs_out_s as number))} | ${f(r.loop_lag_p99_ms)} | ${r.step_valid ? "yes" : "no: " + r.step_notes} |`),
].join("\n");
const entry = `### ${run} (${runValid ? "valid" : "INVALID: " + runNotes.join("; ")})
- ladder ${meta.ladder}, ${meta.gateways} gateway(s), LB ${meta.lb_mode}, config \`${meta.config_name}\`, rep ${meta.rep}; ${meta.date}; git ${meta.git_sha}; k6 ${meta.k6_version}
- k6: ${k6.steps} steps x ${k6.step_editors} editors, ${k6.step_s} s per step (ramp ${k6.ramp_s} s), ${k6.docs} documents, ${k6.editors_per_vu} editors per VU, ${k6.edit_hz} Hz open loop, latency sample 1/${k6.latency_sample_every}
- caps: gateway ${meta.gateway_quota_us}/${meta.gateway_period_us} us CFS (${quotaCores} vCPU), ${meta.gateway_mem}, cpuset ${meta.gateway_cpuset}; k6 cpuset ${meta.k6_cpuset}; gateway flags: ${meta.gateway_flags}
- host load average (1 min) at start / end: ${meta.load_start} / ${meta.load_end}
- audit: ${audit ? `${audit.docs} documents, ${audit.acked_clients} editors' acknowledged prefixes checked, **${audit.missing} missing**` : "none"}
- result: ${limited ? `no step above ${LIMIT} ms (ladder- or generator-limited, highest step ${rows[rows.length - 1]?.editors} editors)` : `knee at ${kneeRow!.editors} editors (p99 ${f(kneeRow!.sync_p99_ms)} ms)`}; sustained editors (p99 <= ${LIMIT} ms, valid): ${sustained ?? "none"}
${socketNote ? `- note: ${socketNote} (an overloaded gateway was marked down by the load balancer health check; the steps below the knee are unaffected)\n` : ""}- files: \`results/runs/${run}.json\` (raw files are gitignored: \`results/raw/${run}/\`)

${table}
`;
const ltPath = "LOADTEST.md";
const header = `# LOADTEST

One entry per load-test run, valid or not, in the order the runs were made. Method: SPEC.md section 9; harness: \`scripts/run-ladder.sh\`.
All numbers are from one shared 3-core host (cores 19-21) whose load average from other users is far above 1, with the load generator on the same host:
they show how this system behaves under those conditions, not what a dedicated machine would do. Sync latency is measured end to end by k6 (timestamp
inside the token written by editor A, compared at editor B in the same k6 process; 1 ms resolution).

`;
let body = fs.existsSync(ltPath) ? fs.readFileSync(ltPath, "utf8") : header;
body = body.replace(new RegExp(`### ${run} \\([\\s\\S]*?(?=\\n### |$)`), "").trimEnd() + "\n\n" + entry;
fs.writeFileSync(ltPath, body);
console.log(`${run}: ${runValid ? "valid" : "INVALID (" + runNotes.join("; ") + ")"}; knee ${summary.knee_editors ?? "none"}; sustained ${sustained ?? "none"}; ${rows.filter((r) => r.step_valid).length}/${rows.length} steps valid`);
