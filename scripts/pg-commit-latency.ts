// How long does one durable group commit take on this host? (SPEC section 15: > 50 ms p99 would mean tmpfs.)
// Usage: DATABASE_URL=... tsx scripts/pg-commit-latency.ts [n=300]   -> results/pg-commit-latency.json
import fs from "node:fs";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { Store } from "../src/server/store.js";

const n = Number(process.argv[2] ?? 300);
const store = new Store(process.env.DATABASE_URL ?? "", { max: 1, queryTimeoutMs: 10_000 });
const doc = randomUUID();
const ms: number[] = [];
for (let i = 0; i < n; i++) {
  const batch = 1 + (i % 16); // batches of 1..16 rows, like a lightly loaded gateway
  const t0 = performance.now();
  await store.appendBatch(Array(batch).fill(doc), Array.from({ length: batch }, () => new Uint8Array(40)), "bench");
  ms.push(performance.now() - t0);
}
await store.pool.query("DELETE FROM doc_updates WHERE doc_id = $1", [doc]);
await store.close();
ms.sort((a, b) => a - b);
const q = (p: number) => +ms[Math.min(ms.length - 1, Math.floor(p * ms.length))].toFixed(2);
const out = { n, p50_ms: q(0.5), p95_ms: q(0.95), p99_ms: q(0.99), max_ms: +ms[ms.length - 1].toFixed(2), load_avg_1m: os.loadavg()[0].toFixed(1), date: new Date().toISOString() };
fs.mkdirSync("results", { recursive: true });
fs.writeFileSync("results/pg-commit-latency.json", JSON.stringify(out, null, 2));
console.log(JSON.stringify(out));
