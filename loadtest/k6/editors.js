// k6 load test: many editors append tokens to shared documents, and every editor measures how long
// the OTHER editors' tokens take to reach it (SPEC section 9). Runs in grafana/k6 (goja), see loadtest/README.md.
//
// One VU hosts EDITORS_PER_VU editors, each with its own WebSocket. The ladder adds STEP_EDITORS editors every
// STEP_S seconds; editors stay connected until the end. Open loop: every editor sends on a timer (EDIT_HZ,
// jittered), whether or not the server keeps up, so a slow server cannot slow the offered load down and hide
// its own latency (coordinated omission).
import http from "k6/http";
import { WebSocket } from "k6/experimental/websockets";
import { Counter, Trend } from "k6/metrics";
import { encText, decodeUpdateStrings, tokensIn } from "./yjs-lite.js";

const env = (k, d) => (__ENV[k] === undefined || __ENV[k] === "" ? d : __ENV[k]);
const num = (k, d) => Number(env(k, d));

const BASE = env("BASE", "haproxy:8080");
const RUN = env("RUN", "adhoc");
const LADDER = env("LADDER", "A"); // A: D_A documents, editors per document grow. B: E_B editors per document, documents grow.
const D_A = num("DOCS", 50);
const E_B = num("EDITORS_PER_DOC", 5);
const STEPS = num("STEPS", 8);
const STEP_EDITORS = num("STEP_EDITORS", 50);
const STEP_S = num("STEP_S", 45);
const RAMP_S = num("RAMP_S", 10);
const SETTLE_S = 5; // after the ramp, before the measurement window opens
const EDIT_HZ = num("EDIT_HZ", 2);
const EPV = num("EDITORS_PER_VU", 20);
const SAMPLE_EVERY = Math.max(1, num("LATENCY_SAMPLE_EVERY", 1));
const AWARENESS = env("AWARENESS", "0") === "1";
const WS_COMPRESSION = env("WS_COMPRESSION", "0") === "1"; // offer permessage-deflate (optimization O2); the gateway must have WS_COMPRESSION=1 too
const DRAIN_S = 3; // after the last step: stop sending, wait for the last acks, then close

// One tags object per step, built once: allocating {step: "3"} for every metric sample was a visible share of k6's CPU.
const TAGS = Array.from({ length: STEPS }, (_, s) => ({ step: String(s) }));

const MAX_EDITORS = STEPS * STEP_EDITORS;
const VUS = Math.ceil(MAX_EDITORS / EPV);
const DOCS = LADDER === "B" ? Math.ceil(MAX_EDITORS / E_B) : D_A;
const docIndex = (e) => (LADDER === "B" ? Math.floor(e / E_B) : e % D_A);

const syncLatency = new Trend("sync_latency_ms", true);
const ackLatency = new Trend("ack_latency_ms", true);
const editsSent = new Counter("edits_sent");
const editsAcked = new Counter("edits_acked");
const updatesRx = new Counter("updates_rx");
const wsErrors = new Counter("ws_errors");
const decodeErrors = new Counter("decode_errors");
const earlyCloses = new Counter("ws_early_closes");
const editorsConnected = new Counter("editors_connected"); // HELLO received

// Dummy thresholds that never fail: k6 only reports submetrics (the per-step numbers) for metrics that have a threshold.
const thresholds = { decode_errors: ["count<1000000"] };
for (let s = 0; s < STEPS; s++) {
  for (const m of ["sync_latency_ms", "ack_latency_ms"]) thresholds[`${m}{step:${s}}`] = ["max>=0"];
  for (const m of ["edits_sent", "edits_acked", "updates_rx", "editors_connected"]) thresholds[`${m}{step:${s}}`] = ["count>=0"];
}

export const options = {
  scenarios: {
    editors: { executor: "per-vu-iterations", vus: VUS, iterations: 1, maxDuration: `${STEPS * STEP_S + 120}s` },
  },
  thresholds,
  summaryTrendStats: ["avg", "min", "med", "max", "p(50)", "p(90)", "p(95)", "p(99)", "count"],
  setupTimeout: "180s",
  discardResponseBodies: false,
};

// ---- setup: documents and tokens (one per editor) -------------------------------------------------
export function setup() {
  const json = { headers: { "content-type": "application/json" } };
  const mint = (sub) => http.post(`http://${BASE}/auth/dev-token`, JSON.stringify({ sub, name: sub }), json);
  const owner = JSON.parse(mint(`${RUN}-owner`).body).token;
  const docs = [];
  const reqs = [];
  for (let i = 0; i < DOCS; i++) reqs.push(["POST", `http://${BASE}/docs`, JSON.stringify({ title: `${RUN}-${i}`, linkAccess: "edit" }), { headers: { "content-type": "application/json", authorization: `Bearer ${owner}` } }]);
  for (let i = 0; i < reqs.length; i += 50) {
    for (const r of http.batch(reqs.slice(i, i + 50))) {
      if (r.status !== 201) throw new Error(`doc create failed: ${r.status} ${r.body}`);
      docs.push(JSON.parse(r.body).id);
    }
  }
  const tokens = [];
  for (let i = 0; i < MAX_EDITORS; i += 50) {
    const batch = [];
    for (let e = i; e < Math.min(i + 50, MAX_EDITORS); e++) batch.push(["POST", `http://${BASE}/auth/dev-token`, JSON.stringify({ sub: `${RUN}-e${e}`, name: `e${e}` }), json]);
    for (const r of http.batch(batch)) {
      if (r.status !== 200) throw new Error(`token failed: ${r.status}`);
      tokens.push(JSON.parse(r.body).token);
    }
  }
  const startMs = Date.now() + 6000;
  console.log("START " + startMs); // run-ladder / summarize-run read the ladder's t0 from the log
  return { docs, tokens, startMs };
}

// ---- varint helpers for the two frames we write -----------------------------------------------------
const vu = (a, n) => { while (n > 127) { a.push(128 | (n % 128)); n = Math.floor(n / 128); } a.push(n); };
const rdVu = (b, p) => { let n = 0, m = 1; for (;;) { const x = b[p.i++]; n += (x & 127) * m; if (x < 128) return n; m *= 128; } };

function editFrame(seq, update) {
  const a = [];
  vu(a, 3); vu(a, seq); vu(a, 0); // MSG_EDIT, seq, empty traceparent string
  vu(a, update.length);
  const out = new Uint8Array(a.length + update.length);
  out.set(a); out.set(update, a.length);
  return out;
}
function awarenessFrame(client, clock) {
  const json = JSON.stringify({ user: { name: `k6-${client}` }, cursor: { anchor: 0, head: 0 } });
  const p = [];
  vu(p, 1); vu(p, client); vu(p, clock); vu(p, json.length);
  for (let i = 0; i < json.length; i++) p.push(json.charCodeAt(i));
  const f = [];
  vu(f, 1); vu(f, p.length); // MSG_AWARENESS, varuint8array
  return Uint8Array.from(f.concat(p));
}

// ---- one editor ---------------------------------------------------------------------------------------
export default function (data) {
  const { docs, tokens, startMs } = data;
  const endMs = startMs + STEPS * STEP_S * 1000;
  const vuIndex = __VU - 1;
  const stepOf = (t) => Math.floor((t - startMs) / (STEP_S * 1000));
  // A sample counts only inside the measurement window of its step.
  const inWindow = (t) => {
    const s = stepOf(t);
    if (s < 0 || s >= STEPS) return -1;
    const off = t - startMs - s * STEP_S * 1000;
    return off >= (RAMP_S + SETTLE_S) * 1000 ? s : -1;
  };
  const editors = [];
  let rxPending = 0; // frames received since the last flush (updates_rx is informational: attributed to the step of the flush)
  const flushRx = () => {
    const s = inWindow(Date.now());
    if (rxPending > 0 && s >= 0) updatesRx.add(rxPending, TAGS[s]);
    rxPending = 0;
  };
  const flushTimer = setInterval(flushRx, 1000);

  for (let j = 0; j < EPV; j++) {
    const e = vuIndex * EPV + j;
    if (e >= MAX_EDITORS) break;
    const step = Math.floor(e / STEP_EDITORS);
    const connectAt = startMs + step * STEP_S * 1000 + Math.random() * RAMP_S * 1000;
    const st = {
      e, doc: docs[docIndex(e)], client: 1 + Math.floor(Math.random() * 4294967294),
      clock: 0, seq: 0, sent: new Map(), ackedEnd: 0, rx: 0, ws: null, open: false, closing: false, awClock: 0,
    };
    editors.push(st);
    setTimeout(() => connect(st, tokens[e]), Math.max(0, connectAt - Date.now()));
  }

  function connect(st, token) {
    const ws = new WebSocket(`ws://${BASE}/ws/${st.doc}`, null, WS_COMPRESSION ? { headers: { authorization: `Bearer ${token}` }, compression: "deflate" } : { headers: { authorization: `Bearer ${token}` } });
    ws.binaryType = "arraybuffer";
    st.ws = ws;
    ws.addEventListener("open", () => { st.open = true; schedule(st); if (AWARENESS) awareness(st); });
    ws.addEventListener("error", () => wsErrors.add(1));
    ws.addEventListener("close", () => { st.open = false; if (!st.closing) earlyCloses.add(1); });
    ws.addEventListener("message", (ev) => onFrame(st, new Uint8Array(ev.data)));
  }

  function schedule(st) {
    if (!st.open || st.closing) return;
    const wait = (1000 / EDIT_HZ) * (0.5 + Math.random()); // 2 Hz +-50 %
    setTimeout(() => {
      if (!st.open || st.closing || Date.now() >= endMs) return;
      send(st);
      schedule(st);
    }, wait);
  }

  function send(st) {
    const now = Date.now();
    const str = `${now}:${st.e};`;
    const update = encText(st.client, st.clock, str, st.clock === 0 ? -1 : st.clock - 1, "t");
    const seq = ++st.seq;
    st.sent.set(seq, { t: now, end: st.clock + str.length });
    st.clock += str.length;
    st.ws.send(editFrame(seq, update));
    const s = inWindow(now);
    if (s >= 0) editsSent.add(1, TAGS[s]);
  }

  function awareness(st) {
    if (!st.open || st.closing) return;
    st.ws.send(awarenessFrame(st.client, ++st.awClock));
    setTimeout(() => awareness(st), 5000);
  }

  function onFrame(st, b) {
    const type = b[0];
    if (type === 2) { // ACK
      const p = { i: 1 };
      const seq = rdVu(b, p);
      const rec = st.sent.get(seq);
      if (!rec) return;
      st.sent.delete(seq);
      if (rec.end > st.ackedEnd) st.ackedEnd = rec.end;
      const s = inWindow(rec.t); // attributed to the step in which the edit was SENT
      if (s >= 0) { editsAcked.add(1, TAGS[s]); ackLatency.add(Date.now() - rec.t, TAGS[s]); }
    } else if (type === 0 && b[1] === 2) { // SYNC / update
      // Hot path (up to tens of thousands of frames per second in ladder A): count locally, flushed once a second,
      // and look at the clock and decode only for the sampled frames.
      rxPending++;
      if (++st.rx % SAMPLE_EVERY !== 0) return;
      const now = Date.now();
      const s = inWindow(now);
      if (s < 0) return;
      try {
        const p = { i: 2 };
        const len = rdVu(b, p);
        const tokens = tokensIn(decodeUpdateStrings(b.subarray(p.i, p.i + len)));
        for (let k = 0; k < tokens.length; k++) syncLatency.add(Math.max(0, now - tokens[k][0]), TAGS[s]);
      } catch (err) { decodeErrors.add(1); }
    } else if (type === 4) {
      editorsConnected.add(1, TAGS[Math.floor(st.e / STEP_EDITORS)]); // attributed to the step that introduced this editor
    }
    // everything else (server step1, awareness) is ignored: the editors never ask for the current state, they only listen live
  }

  // The iteration lives until the ladder is over; then stop sending, wait for the last acks, log, close.
  return new Promise((resolve) => {
    setTimeout(() => {
      clearInterval(flushTimer);
      for (const st of editors) {
        st.closing = true;
        console.log("ACKED " + JSON.stringify({ c: st.client, d: st.doc, n: st.ackedEnd }));
        if (st.ws) { try { st.ws.close(1000); } catch (err) { /* already closed */ } }
      }
      resolve();
    }, Math.max(0, endMs + DRAIN_S * 1000 - Date.now()));
  });
}

// ---- summary: per-step table, no per-sample output ---------------------------------------------------------
export function handleSummary(data) {
  const m = data.metrics;
  const get = (name) => (m[name] ? m[name].values : null);
  const trend = (name) => {
    const v = get(name);
    return v ? { count: v.count, p50: v["p(50)"], p90: v["p(90)"], p95: v["p(95)"], p99: v["p(99)"], max: v.max, avg: v.avg } : null;
  };
  const count = (name) => { const v = get(name); return v ? v.count : 0; };
  const steps = [];
  for (let s = 0; s < STEPS; s++) {
    const sent = count(`edits_sent{step:${s}}`), acked = count(`edits_acked{step:${s}}`);
    steps.push({
      step: s, editors: Math.min((s + 1) * STEP_EDITORS, MAX_EDITORS),
      sync: trend(`sync_latency_ms{step:${s}}`), ack: trend(`ack_latency_ms{step:${s}}`),
      edits_sent: sent, edits_acked: acked, ack_ratio: sent ? acked / sent : null,
      updates_rx: count(`updates_rx{step:${s}}`), editors_hello: count(`editors_connected{step:${s}}`),
    });
  }
  const out = {
    run: RUN, ladder: LADDER, docs: DOCS, steps: STEPS, step_editors: STEP_EDITORS, step_s: STEP_S, ramp_s: RAMP_S,
    editors_per_vu: EPV, vus: VUS, edit_hz: EDIT_HZ, latency_sample_every: SAMPLE_EVERY, awareness: AWARENESS,
    totals: {
      edits_sent: count("edits_sent"), edits_acked: count("edits_acked"), updates_rx: count("updates_rx"),
      ws_errors: count("ws_errors"), ws_early_closes: count("ws_early_closes"), decode_errors: count("decode_errors"),
      editors_hello_total: count("editors_connected"),
    },
    per_step: steps,
  };
  return { [`/results/raw/${RUN}/k6-summary.json`]: JSON.stringify(out, null, 1), stdout: `k6 run ${RUN}: steps=${STEPS} editors=${MAX_EDITORS} sent=${out.totals.edits_sent} acked=${out.totals.edits_acked} errors=${out.totals.ws_errors} decode_errors=${out.totals.decode_errors}\n` };
}
