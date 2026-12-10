// E6 (SPEC 13): what does compaction buy? Time to open a document whose log has L rows, with and without a snapshot.
//   tsx scripts/e6-compaction.ts   (stack up with one gateway; scripts/up.sh 1 rr)
// Per length L and repeat, two fresh documents get the same L single-token updates in doc_updates:
//   "log"      : the document keeps its L rows;  "snapshot": the same rows are folded by Store.compact first.
// Measured per document:
//   in-process : Store.loadDoc (SQL read) and Y.applyUpdate of everything it returned (what Room.load does), CPU pinned by the caller;
//   end to end : a real CollabProvider connects through HAProxy to the 0.4 vCPU gateway; time from connect() to status "synced"
//                (upgrade, JWT, room load from Postgres, sync steps, transfer).
// Honest limits written into the result file: documents are inserted just before they are read, so Postgres serves them from its
// buffer cache (a cold read from disk would make the log variant slower, not faster); one client, one host, the load average is recorded.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import * as Y from "yjs";
import { CollabProvider, type WebSocketCtor } from "../src/client/provider.js";
import { Store } from "../src/server/store.js";
import { spread } from "./failure/lib.js";

const LENGTHS = (process.env.E6_LENGTHS ?? "0,1000,10000,50000").split(",").map(Number);
const REPEATS = Number(process.env.E6_REPEATS ?? 5);
const BASE = "127.0.0.1:18741";
const env = fs.readFileSync(".env", "utf8");
const pw = /^PG_PASSWORD=(.*)$/m.exec(env)?.[1] ?? "";
const store = new Store(`postgres://collab:${pw}@127.0.0.1:18742/collab`, { max: 2, queryTimeoutMs: 120_000 });
const loadavg = () => Number(fs.readFileSync("/proc/loadavg", "utf8").split(" ")[0]);

const post = async (p: string, body: unknown, token?: string) => {
  const r = await fetch(`http://${BASE}${p}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${p} ${r.status}`);
  return (await r.json()) as Record<string, string>;
};
const token = (await post("/auth/dev-token", { sub: "e6", name: "e6" })).token;

// One writer produces max(L) updates that look like the editor workload: a 16-character token appended at the end.
const MAX = Math.max(...LENGTHS);
const src = new Y.Doc();
const rows: Uint8Array[] = [];
src.on("update", (u: Uint8Array) => rows.push(u));
const t = src.getText("t");
for (let i = 0; i < MAX; i++) t.insert(t.length, `${1700000000000 + i}:7;`);
const rowBytes = (n: number) => rows.slice(0, n).reduce((s, r) => s + r.length, 0);

async function newDoc(L: number): Promise<string> {
  const id = (await post("/docs", { title: `e6-${L}`, linkAccess: "edit" }, token)).id;
  for (let i = 0; i < L; i += 2000) { // chunks as the gateway's group commit would send them, but larger
    const part = rows.slice(i, Math.min(L, i + 2000));
    await store.appendBatch(part.map(() => id), part, "e6");
  }
  return id;
}

async function inProcess(id: string) {
  const t0 = performance.now();
  const loaded = await store.loadDoc(id);
  const t1 = performance.now();
  const d = new Y.Doc();
  if (loaded.state) Y.applyUpdate(d, loaded.state);
  for (const u of loaded.updates) Y.applyUpdate(d, u);
  const t2 = performance.now();
  const chars = d.getText("t").length;
  d.destroy();
  return { sql_ms: t1 - t0, apply_ms: t2 - t1, total_ms: t2 - t0, rows: loaded.updates.length, has_snapshot: !!loaded.state, chars };
}

async function endToEnd(id: string): Promise<number> {
  const ydoc = new Y.Doc();
  const p = new CollabProvider({ url: `ws://${BASE}`, docId: id, doc: ydoc, tokenProvider: async () => token, WebSocketImpl: WebSocket as unknown as WebSocketCtor, tokenInQuery: false });
  const t0 = performance.now();
  const done = new Promise<number>((resolve, reject) => {
    p.on("status", (s: string) => { if (s === "synced") resolve(performance.now() - t0); });
    setTimeout(() => reject(new Error("not synced in 60 s")), 60_000);
  });
  p.connect();
  try { return await done; } finally { p.destroy(); ydoc.destroy(); }
}

const out: Array<Record<string, unknown>> = [];
const ids: string[] = [];
for (const L of LENGTHS) {
  const per: Record<string, number[]> = { log_sql: [], log_apply: [], log_total: [], log_e2e: [], snap_sql: [], snap_apply: [], snap_total: [], snap_e2e: [], compact_ms: [] };
  let snapBytes = 0, lastRows = 0, lastSnapRows = 0, chars = 0;
  const loadStart = loadavg();
  for (let r = 0; r < REPEATS; r++) {
    const a = await newDoc(L), b = await newDoc(L); ids.push(a, b);
    // alternate which variant goes first so a warm cache does not always favour the same one
    const order = r % 2 === 0 ? ["log", "snap"] : ["snap", "log"];
    const tc0 = performance.now();
    const c = await store.compact(b);
    per.compact_ms.push(performance.now() - tc0);
    if (L > 0 && c.result !== "compacted") throw new Error(`compaction of ${L} rows returned ${c.result}`);
    for (const v of order) {
      const id = v === "log" ? a : b;
      const ip = await inProcess(id);
      const e2e = await endToEnd(id);
      const k = v === "log" ? "log" : "snap";
      per[`${k}_sql`].push(ip.sql_ms); per[`${k}_apply`].push(ip.apply_ms); per[`${k}_total`].push(ip.total_ms); per[`${k}_e2e`].push(e2e);
      if (v === "log") { lastRows = ip.rows; chars = ip.chars; } else lastSnapRows = ip.rows;
    }
    const s = (await store.pool.query("SELECT length(state) AS n FROM doc_snapshots WHERE doc_id = $1", [b])).rows[0];
    snapBytes = s ? Number(s.n) : 0;
    console.log(`L=${L} repeat ${r + 1}/${REPEATS}: log e2e ${per.log_e2e.at(-1)!.toFixed(0)} ms, snapshot e2e ${per.snap_e2e.at(-1)!.toFixed(0)} ms, compaction ${per.compact_ms.at(-1)!.toFixed(0)} ms`);
  }
  const f = (xs: number[]) => { const s = spread(xs)!; return { median: +s.median.toFixed(1), min: +s.min.toFixed(1), max: +s.max.toFixed(1) }; };
  out.push({
    log_rows: L, chars, rows_loaded_log: lastRows, rows_loaded_snapshot: lastSnapRows, log_bytes: rowBytes(L), snapshot_bytes: snapBytes,
    log: { sql_ms: f(per.log_sql), apply_ms: f(per.log_apply), total_ms: f(per.log_total), end_to_end_ms: f(per.log_e2e) },
    snapshot: { sql_ms: f(per.snap_sql), apply_ms: f(per.snap_apply), total_ms: f(per.snap_total), end_to_end_ms: f(per.snap_e2e) },
    compaction_ms: f(per.compact_ms), load_average_at_start: loadStart, load_average_at_end: loadavg(),
  });
}

// clean up the documents of this experiment
await store.pool.query("DELETE FROM doc_updates WHERE doc_id = ANY($1::uuid[])", [ids]);
await store.pool.query("DELETE FROM doc_snapshots WHERE doc_id = ANY($1::uuid[])", [ids]);
await store.pool.query("DELETE FROM docs WHERE id = ANY($1::uuid[])", [ids]);
await store.close();

const res = {
  experiment: "E6", date: new Date().toISOString(), repeats: REPEATS, git_sha: (await import("node:child_process")).execSync("git rev-parse --short HEAD").toString().trim(),
  gateway: "1 gateway, 0.4 vCPU, 512 MiB, behind HAProxy; client, harness and Postgres on the same host",
  method: "L single-token updates (16 characters each) inserted in doc_updates; 'snapshot' = the same rows folded by Store.compact before reading. in-process = Store.loadDoc + Y.applyUpdate; end_to_end = CollabProvider connect() until status synced.",
  caveats: ["rows were inserted just before they were read, so Postgres serves them from its buffer cache", "one host, one client; the load average is recorded per length", "milliseconds, median with min-max over the repeats"],
  results: out,
};
fs.mkdirSync("results", { recursive: true });
fs.writeFileSync("results/compaction.json", JSON.stringify(res, null, 1) + "\n");
console.log("wrote results/compaction.json");
process.exit(0);
