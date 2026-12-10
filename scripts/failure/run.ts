// Failure-test harness (SPEC section 10).
//   tsx scripts/failure/run.ts <gateway-kill|gateway-kill-hash|redis-restart|pg-partition> --gateways N --reps R
// The stack must be up with N gateways (scripts/up.sh N rr|hash). 40 real Yjs clients (the shared provider) edit 8 documents
// through HAProxy; a fault is injected at t = 20 s; after the editing stops the harness waits for quiescence and checks
//   1. the acknowledged-edit audit (scripts/verify.ts: every acknowledged Yjs id is in Postgres), plus a negative control,
//   2. every client's text equals the text rebuilt from Postgres,
//   3. nothing is left unacknowledged,
//   4. no container exited that should not have.
// Results: results/failure/<scenario>-g<N>.json (one entry per repetition, kept across invocations), raw acks in results/raw/failure/.
import fs from "node:fs";
import path from "node:path";
import WebSocket from "ws";
import * as Y from "yjs";
import { CollabProvider, type WebSocketCtor } from "../../src/client/provider.js";
import { decoder, MSG_HELLO, readHello, readType } from "../../src/protocol.js";
import { Store } from "../../src/server/store.js";
import { verify } from "../verify.js";
import * as dk from "./docker.js";
import { sleep } from "./docker.js";
import { itemsOf, lateUntil, pct, placementDiff, spread, tokenTimes, type AckItem } from "./lib.js";
import { scenarios } from "./scenarios.js";

const args = process.argv.slice(2);
const scenarioName = args[0];
const opt = (n: string, d: number) => { const i = args.indexOf(`--${n}`); return i > 0 ? Number(args[i + 1]) : d; };
const N = opt("gateways", 2), REPS = opt("reps", 5), CLIENTS = opt("clients", 40), DOCS = opt("docs", 8);
const TAG = args.includes("--tag") ? `-${args[args.indexOf("--tag") + 1]}` : ""; // result file suffix, e.g. -final for the re-run on the final configuration
const EDIT_HZ = opt("edit-hz", 8), DURATION_S = opt("duration", 60), FAULT_S = opt("fault-at", 20);
const OUT_DIR = "results/failure", RAW_DIR = "results/raw/failure";
if (!scenarioName || !scenarios[scenarioName]) { console.error(`usage: run.ts <${Object.keys(scenarios).join("|")}> --gateways N --reps R`); process.exit(2); }

const env = fs.readFileSync(path.join(dk.ROOT, ".env"), "utf8");
const pgPassword = /^PG_PASSWORD=(.*)$/m.exec(env)?.[1] ?? "";
const BASE = "127.0.0.1:18741";
const LATE_MS = 500; // a token delivered later than this after its creation counts as "late" (converge_after_fault_ms)
const DBURL = `postgres://collab:${pgPassword}@127.0.0.1:18742/collab`;
const post = async (p: string, body: unknown, token?: string) => {
  const r = await fetch(`http://${BASE}${p}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${p} ${r.status}`);
  return (await r.json()) as Record<string, string>;
};
const devToken = async (sub: string) => (await post("/auth/dev-token", { sub, name: sub })).token;

// ---- one simulated user ---------------------------------------------------------------------------------------
export interface Client {
  i: number; doc: string; ydoc: Y.Doc; text: Y.Text; p: CollabProvider;
  created: Map<number, number>; // clock of an edit's first struct -> creation time
  closes: Array<{ t: number; code: number; gw: string }>;
  hellos: Array<{ t: number; gw: string }>;
  synceds: number[];
  editing: boolean;
}
export interface Ctx {
  N: number; lbMode: string; faultAt: number; ev: Record<string, unknown>;
  waitUntil(ms: number): Promise<void>;
  connectionsPerGateway(): Record<string, number>;
  placement(): Promise<Record<string, string>>;
  startFreshRoomClient(): void;
}

interface RepState {
  clients: Client[]; docs: string[]; acks: AckItem[];
  ackLat: Array<{ t: number; ms: number }>; lag: Array<{ recv: number; lag: number }>;
  ackedOps: number; fresh?: Client;
}

function makeClient(st: RepState, i: number, doc: string, count = true): Client {
  const ydoc = new Y.Doc();
  const c = {
    i, doc, ydoc, text: ydoc.getText("t"), created: new Map(), closes: [], hellos: [], synceds: [], editing: false,
  } as unknown as Client;
  c.p = new CollabProvider({
    url: `ws://${BASE}`, docId: doc, doc: ydoc, tokenProvider: () => devToken(`fx${i}`), WebSocketImpl: WebSocket as unknown as WebSocketCtor, tokenInQuery: false,
  });
  c.p.on("close", (code: number) => c.closes.push({ t: Date.now(), code, gw: c.p.gatewayId }));
  c.p.on("hello", (h: { gatewayId: string }) => c.hellos.push({ t: Date.now(), gw: h.gatewayId }));
  c.p.on("status", (s: string) => { if (s === "synced") c.synceds.push(Date.now()); });
  // creation time of every local edit, keyed by the clock of its first struct (the edit always inserts a token)
  ydoc.on("update", (u: Uint8Array, origin: unknown) => {
    if (origin === c.p) {
      const now = Date.now();
      for (const t of tokenTimes(u)) st.lag.push({ recv: now, lag: now - t }); // delivery lag of tokens written by others
      return;
    }
    const s = Y.decodeUpdate(u).structs.find((x) => x.id.client === ydoc.clientID);
    if (s) c.created.set(s.id.clock, Date.now());
  });
  c.p.on("acked", (_seq: number, u: Uint8Array) => {
    const now = Date.now();
    for (const it of itemsOf(doc, u)) {
      st.acks.push(it);
      if (it.del || it.client !== ydoc.clientID) continue;
      for (let k = it.clock; k < it.clock + it.len; k++) {
        const t0 = c.created.get(k);
        if (t0 !== undefined) { st.ackLat.push({ t: now, ms: now - t0 }); c.created.delete(k); st.ackedOps++; }
      }
    }
  });
  if (count) st.clients.push(c);
  c.p.connect();
  return c;
}

function editLoop(c: Client, stop: () => boolean) {
  const gap = 1000 / EDIT_HZ;
  const tick = () => {
    if (stop()) return;
    const now = Date.now();
    c.ydoc.transact(() => {
      const len = c.text.length;
      if (len > 40 && Math.random() < 0.3) c.text.delete(Math.floor(Math.random() * (len - 3)), 1 + Math.floor(Math.random() * 3));
      c.text.insert(Math.floor(Math.random() * (c.text.length + 1)), `${now}:${c.i};`);
    });
    setTimeout(tick, gap * (0.5 + Math.random()));
  };
  setTimeout(tick, Math.random() * gap);
}

/** Which gateway serves a document right now: open a throw-away socket, read HELLO. */
function probeGateway(doc: string): Promise<string> {
  return new Promise(async (resolve) => {
    const ws = new WebSocket(`ws://${BASE}/ws/${doc}`, { headers: { authorization: `Bearer ${await devToken("probe")}` } });
    const done = (v: string) => { clearTimeout(t); ws.terminate(); resolve(v); };
    const t = setTimeout(() => done("timeout"), 4000);
    ws.on("message", (d: Buffer) => { const dec = decoder(new Uint8Array(d)); if (readType(dec) === MSG_HELLO) done(readHello(dec).gatewayId); });
    ws.on("error", () => done("error"));
  });
}

// ---- preparation ------------------------------------------------------------------------------------------------
async function prepare() {
  // a previous repetition may have left a gateway stopped or Postgres cut off
  for (const g of await dk.gateways()) if (!g.running) await dk.start(g.name);
  const pgn = `${dk.PROJECT}-postgres-1`;
  if (!(await dk.netInfo(pgn))) await dk.netConnect(pgn, { aliases: ["postgres", "collab-backend-postgres-1"], ip: "" }).catch(() => {});
  await dk.docker("exec", pgn, "psql", "-q", "-U", "collab", "-c", "TRUNCATE doc_updates, doc_snapshots, doc_members, docs");
  const gws = await dk.gateways();
  if (gws.length !== N) throw new Error(`expected ${N} gateway containers, found ${gws.length}; run scripts/up.sh ${N} <rr|hash>`);
  await Promise.all(gws.map((g) => dk.restart(g.name)));
  for (let i = 0; i < 90; i++) { if (dk.upCount(await dk.haproxyServers().catch(() => ({}))) >= N) break; await sleep(1000); }
  if (dk.upCount(await dk.haproxyServers()) < N) throw new Error("load balancer does not see all gateways");
  await sleep(3000); // Prometheus needs a scrape of the fresh processes
}

// ---- one repetition -------------------------------------------------------------------------------------------------
async function repetition(rep: number) {
  const lbMode = await dk.lbMode();
  if (scenarioName === "gateway-kill-hash" && lbMode !== "hash") throw new Error("gateway-kill-hash needs LB mode hash: scripts/up.sh N hash");
  await prepare();
  const gwBefore = Object.fromEntries(await Promise.all((await dk.gateways()).map(async (g) => [g.name, await dk.inspect(g.name)] as const)));
  const infraBefore = Object.fromEntries(await Promise.all(["redis-1", "postgres-1", "haproxy-1"].map(async (n) => [n, await dk.inspect(`${dk.PROJECT}-${n}`)] as const)));

  const owner = await devToken("fx-owner");
  const docs: string[] = [];
  for (let i = 0; i < DOCS + 1; i++) docs.push((await post("/docs", { title: `fx${rep}-${i}`, linkAccess: "edit" }, owner)).id);
  const freshDoc = docs.pop()!; // the extra one stays closed until the partition scenario opens it
  const st: RepState = { clients: [], docs, acks: [], ackLat: [], lag: [], ackedOps: 0 };
  for (let i = 0; i < CLIENTS; i++) makeClient(st, i, docs[i % DOCS]);
  for (let i = 0; i < 300 && !st.clients.every((c) => c.p.synced); i++) await sleep(100);
  if (!st.clients.every((c) => c.p.synced)) throw new Error("clients did not sync");

  const catchups0 = await dk.promQuery("sum(collab_catchups_total)");
  const t0 = Date.now();
  const faultAt = t0 + FAULT_S * 1000;
  const ev: Record<string, unknown> = {};
  const connectionsPerGateway = () => {
    const m: Record<string, number> = {};
    for (const c of st.clients) if (c.p.status === "synced") m[c.p.gatewayId] = (m[c.p.gatewayId] ?? 0) + 1;
    return m;
  };
  const ctx: Ctx = {
    N, lbMode, faultAt, ev,
    waitUntil: async (ms) => { const d = ms - Date.now(); if (d > 0) await sleep(d); },
    connectionsPerGateway,
    placement: async () => Object.fromEntries(await Promise.all(docs.map(async (d) => [d, await probeGateway(d)] as const))),
    startFreshRoomClient: () => { st.fresh = makeClient(st, 1000, freshDoc, false); },
  };

  // editing + a 1 s sampler for the timeline
  let editing = true;
  for (const c of st.clients) editLoop(c, () => !editing);
  const timeline: Array<Record<string, unknown>> = [];
  let lastAcked = 0, lagIdx = 0;
  const sampler = setInterval(() => {
    const lags = st.lag.slice(lagIdx).map((x) => x.lag); lagIdx = st.lag.length;
    timeline.push({
      t: +((Date.now() - t0) / 1000).toFixed(1), acked_ops: st.ackedOps - lastAcked, conns: connectionsPerGateway(),
      pending: st.clients.reduce((s, c) => s + c.p.pending.size, 0), lag_p99_ms: lags.length ? pct(lags, 99) : null, lag_max_ms: lags.length ? Math.max(...lags) : null,
    });
    lastAcked = st.ackedOps;
  }, 1000);

  const scenario = scenarios[scenarioName](ctx);
  let scenarioError: string | null = null;
  scenario.catch((e) => { scenarioError = String(e); });
  await ctx.waitUntil(t0 + DURATION_S * 1000);
  editing = false;
  const tStop = Date.now();
  await scenario.catch(() => {});
  // ---- quiescence and convergence ----------------------------------------------------------------------------------
  await Promise.all(st.clients.map((c) => c.p.whenIdle(30_000)));
  const unackedEnd = st.clients.reduce((s, c) => s + c.p.pending.size, 0);
  const quiescentMs = Date.now() - tStop;
  const store = new Store(DBURL, { max: 2, queryTimeoutMs: 30_000 });
  let converged = false, convergeMs = -1;
  const tc = Date.now();
  while (Date.now() - tc < 20_000) {
    const texts = await Promise.all(docs.map((d) => store.text(d)));
    if (docs.every((d, k) => st.clients.filter((c) => c.doc === d).every((c) => c.text.toString() === texts[k]))) { converged = true; convergeMs = Date.now() - tc; break; }
    await sleep(300);
  }
  clearInterval(sampler);
  // Not converged: say exactly who lacks what. Compare each client's state vector with the one rebuilt from Postgres.
  // `client_lacks` = Yjs ids that Postgres has and the client does not (an update that never reached it);
  // `client_has_extra` = ids the client has and Postgres does not (an update that was never persisted).
  const divergence: Array<Record<string, unknown>> = [];
  if (!converged) {
    for (const d of docs) {
      const loaded = await store.loadDoc(d);
      const merged = Y.mergeUpdates([...(loaded.state ? [loaded.state] : []), ...loaded.updates]);
      const pgSv = Y.decodeStateVector(Y.encodeStateVectorFromUpdate(merged));
      for (const c of st.clients.filter((x) => x.doc === d)) {
        const sv = Y.decodeStateVector(Y.encodeStateVector(c.ydoc));
        const lacks: string[] = [], extra: string[] = [];
        for (const [cl, clock] of pgSv) if ((sv.get(cl) ?? 0) < clock) lacks.push(`${cl}:${sv.get(cl) ?? 0}..${clock}`);
        for (const [cl, clock] of sv) if ((pgSv.get(cl) ?? 0) < clock) extra.push(`${cl}:${pgSv.get(cl) ?? 0}..${clock}`);
        const pending = (c.ydoc as unknown as { store: { pendingStructs: unknown } }).store.pendingStructs !== null;
        if (lacks.length || extra.length || c.text.toString() !== (await store.text(d))) divergence.push({ doc: d, client: c.i, gateway: c.p.gatewayId, status: c.p.status, client_lacks: lacks.slice(0, 5), client_has_extra: extra.slice(0, 5), pending_structs: pending, text_len: c.text.length });
      }
    }
  }

  // ---- audit ---------------------------------------------------------------------------------------------------------
  const rawDir = path.join(RAW_DIR, `${scenarioName}-g${N}${TAG}-r${rep}`);
  fs.mkdirSync(rawDir, { recursive: true });
  fs.writeFileSync(path.join(rawDir, "acks.jsonl"), st.acks.map((a) => JSON.stringify(a)).join("\n") + "\n");
  const audit = await verify(store, st.acks);
  // negative control: an acknowledgement for an id that was never written must be reported as exactly one missing item
  const control = await verify(store, [...st.acks.slice(0, 50), { doc: docs[0], client: 4294967290, clock: 0, len: 1 }]);
  const pgText = Object.fromEntries(await Promise.all(docs.map(async (d) => [d, (await store.text(d)).length] as const)));
  await store.close();

  // ---- container state -------------------------------------------------------------------------------------------------
  const victim = ev.victim as string | undefined;
  const unexpected: string[] = [];
  for (const [name, b] of Object.entries(gwBefore)) {
    const a = await dk.inspect(name);
    if (name === victim) { if (!a.running) unexpected.push(`${name} (killed one was not restarted)`); continue; }
    if (!a.running || a.startedAt !== b.startedAt || a.restarts !== b.restarts) unexpected.push(name);
  }
  for (const [n, b] of Object.entries(infraBefore)) {
    const a = await dk.inspect(`${dk.PROJECT}-${n}`);
    const expectedRestart = (n === "redis-1" && scenarioName === "redis-restart");
    if (!a.running || (!expectedRestart && (a.startedAt !== b.startedAt || a.restarts !== b.restarts))) unexpected.push(`${dk.PROJECT}-${n}`);
  }

  // ---- numbers --------------------------------------------------------------------------------------------------------------
  const faultT = (ev.kill_at ?? ev.fault_at ?? faultAt) as number;
  const main = st.clients;
  const affected = victim ? main.filter((c) => (ev.connections_before && c.hellos.some((h) => h.t < faultT && h.gw === ev.victim_id) && c.closes.some((x) => x.t >= faultT - 200))) : [];
  const reconnect = affected.map((c) => {
    const close = c.closes.find((x) => x.t >= faultT - 200)!;
    const hello = c.hellos.find((h) => h.t > close.t);
    const synced = c.synceds.find((s) => s > close.t);
    return { close_to_hello_ms: hello ? hello.t - close.t : null, close_to_synced_ms: synced ? synced - close.t : null, new_gw: hello?.gw ?? null };
  });
  const rc = reconnect.map((r) => r.close_to_synced_ms).filter((x): x is number => x !== null);
  // Ack latencies attributable to the fault: acks that arrived in the 25 s after it (the partition lasts 10 s, the replacement starts after 15 s).
  // A stall later in the run (the shared host's Postgres sometimes stalls on its own) stays in ack_max_whole_run_ms only.
  const ackAfter = st.ackLat.filter((a) => a.t >= faultT && a.t <= faultT + 25_000).map((a) => a.ms);
  const ackAll = st.ackLat.map((a) => a.ms);
  const affectedSet = new Set(affected);
  const closesAfter = main.flatMap((c) => c.closes.filter((x) => x.t >= faultT - 200).map((x) => ({ ...x, affected: affectedSet.has(c) })));
  const byCode: Record<string, number> = {};
  for (const x of closesAfter) byCode[x.code] = (byCode[x.code] ?? 0) + 1;
  const closesAfterFault = { total: closesAfter.length, by_code: byCode, from_unaffected_clients: closesAfter.filter((x) => !x.affected).length };
  const durS = Math.ceil((Date.now() - t0) / 1000) + 30;
  const catchups1 = await dk.promQuery("sum(collab_catchups_total)");
  const peakQueue = await dk.promQuery(`max(max_over_time(collab_persist_queue_depth[${durS}s]))`);
  const placement = ev.placement_before ? {
    before: ev.placement_before as Record<string, string>,
    during: placementDiff(ev.placement_before as Record<string, string>, ev.placement_during as Record<string, string>, ev.victim_id as string),
    after: placementDiff(ev.placement_before as Record<string, string>, ev.placement_after as Record<string, string>, ev.victim_id as string),
  } : null;
  const fresh = st.fresh && ev.heal_start_at ? (() => {
    const f = st.fresh!, heal = ev.heal_start_at as number, firstSync = f.synceds[0];
    const codes: Record<string, number> = {};
    for (const x of f.closes) if (!firstSync || x.t < firstSync) codes[x.code] = (codes[x.code] ?? 0) + 1;
    return {
      connect_at_s: +(((ev.fresh_room_connect_at as number) - t0) / 1000).toFixed(1), closes_before_first_sync: codes,
      first_synced_ms_after_heal_start: firstSync ? firstSync - heal : null, synced_before_heal: !!firstSync && firstSync < heal,
    };
  })() : null;
  st.clients.forEach((c) => c.p.destroy()); st.fresh?.p.destroy();

  const pass = audit.missing === 0 && control.missing === 1 && converged && unackedEnd === 0 && unexpected.length === 0 && !scenarioError;
  const result = {
    rep, pass, date: new Date().toISOString(), lb_mode: lbMode, load_start: null as number | null,
    clients: CLIENTS, docs: DOCS, edit_hz: EDIT_HZ, duration_s: DURATION_S, fault_at_s: FAULT_S,
    acked_items: st.acks.length, acked_ops: st.ackedOps, missing: audit.missing, control_missing: control.missing,
    converged, converge_after_stop_ms: convergeMs, unacked_end: unackedEnd, quiescent_after_stop_ms: quiescentMs,
    unexpected_container_exits: unexpected, scenario_error: scenarioError,
    reconnect: affected.length ? { affected_clients: affected.length, p50_ms: pct(rc, 50), p95_ms: pct(rc, 95), max_ms: rc.length ? Math.max(...rc) : null, hello_p50_ms: pct(reconnect.map((r) => r.close_to_hello_ms).filter((x): x is number => x !== null), 50) } : null,
    longest_ack_latency_ms: ackAfter.length ? Math.max(...ackAfter) : null, ack_max_whole_run_ms: ackAll.length ? Math.max(...ackAll) : null, ack_p99_ms: pct(ackAll, 99), ack_p99_after_fault_ms: pct(ackAfter, 99),
    converge_after_fault_ms: lateUntil(st.lag, faultT, LATE_MS), max_delivery_lag_ms: st.lag.length ? Math.max(...st.lag.filter((s) => s.recv >= faultT).map((s) => s.lag), 0) : null,
    closes_after_fault: closesAfterFault, late_threshold_ms: LATE_MS,
    catchups_delta: catchups0 !== null && catchups1 !== null ? catchups1 - catchups0 : null, persist_queue_peak: peakQueue,
    pg_text_chars: pgText, divergence, events: ev, placement, fresh_room: fresh, timeline,
  };
  result.load_start = Number(fs.readFileSync("/proc/loadavg", "utf8").split(" ")[0]);
  return result;
}

// ---- main -----------------------------------------------------------------------------------------------------------------
fs.mkdirSync(OUT_DIR, { recursive: true });
const outFile = path.join(OUT_DIR, `${scenarioName}-g${N}${TAG}.json`);
const prev = fs.existsSync(outFile) ? (JSON.parse(fs.readFileSync(outFile, "utf8")).reps as Array<{ rep: number }>) : [];
const reps: Array<Record<string, any>> = [...prev]; // eslint-disable-line @typescript-eslint/no-explicit-any
for (let r = prev.length + 1; r <= REPS; r++) {
  const t = Date.now();
  let res: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  try { res = await repetition(r); } catch (e) { res = { rep: r, pass: false, error: String(e) }; }
  reps.push(res);
  console.log(`${scenarioName} g${N} rep ${r}: ${res.pass ? "PASS" : "FAIL"} acked_items=${res.acked_items} missing=${res.missing} converged=${res.converged} unacked_end=${res.unacked_end} unexpected=${JSON.stringify(res.unexpected_container_exits)} ${res.error ?? res.scenario_error ?? ""} (${Math.round((Date.now() - t) / 1000)} s, load ${res.load_start})`);
  const ok = reps.filter((x) => x.pass);
  const num = (k: string) => reps.map((x) => x[k]).filter((v) => typeof v === "number" && Number.isFinite(v)) as number[];
  const summary = {
    scenario: scenarioName, gateways: N, lb_mode: res.lb_mode, reps: reps.length, passed: ok.length, acked_items_total: reps.reduce((s, x) => s + (x.acked_items ?? 0), 0), missing_total: reps.reduce((s, x) => s + (x.missing ?? 0), 0),
    unacked_end_total: reps.reduce((s, x) => s + (x.unacked_end ?? 0), 0),
    reconnect_p50_ms: spread(reps.map((x) => x.reconnect?.p50_ms).filter((v) => typeof v === "number")), reconnect_p95_ms: spread(reps.map((x) => x.reconnect?.p95_ms).filter((v) => typeof v === "number")),
    reconnect_max_ms: spread(reps.map((x) => x.reconnect?.max_ms).filter((v) => typeof v === "number")),
    longest_ack_latency_ms: spread(num("longest_ack_latency_ms")), converge_after_fault_ms: spread(num("converge_after_fault_ms")),
    lb_down_detect_ms: spread(reps.map((x) => x.events?.lb_down_detect_ms).filter((v) => typeof v === "number")),
    persist_queue_peak: spread(num("persist_queue_peak")), catchups_delta: spread(num("catchups_delta")),
  };
  fs.writeFileSync(outFile, JSON.stringify({ summary, reps }, null, 1) + "\n");
}
process.exit(reps.every((r) => r.pass) ? 0 : 1);
