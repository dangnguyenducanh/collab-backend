// One edit, traced from client A through gateway X, Postgres, Redis, gateway Y to client B (SPEC 8, C2).
// Needs the obs profile: scripts/up.sh 2 rr obs   (gateways export OTLP to Jaeger, this script does too).
// Usage: tsx scripts/trace-one-edit.ts [lb host:port] [jaeger-ui host:port] [otlp host:port]
// Writes results/trace-edit.json (Jaeger's own trace JSON) and results/trace-edit.txt (text waterfall).
import fs from "node:fs";
import WebSocket from "ws";
import * as Y from "yjs";
import { CollabProvider, type WebSocketCtor } from "../src/client/provider.js";
import { Tracing } from "../src/server/tracing.js";

const lb = process.argv[2] ?? "127.0.0.1:18741";
const jaeger = process.argv[3] ?? "127.0.0.1:18746";
const otlp = process.argv[4] ?? "127.0.0.1:18748";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const post = async (path: string, body: unknown, token?: string) => {
  const r = await fetch(`http://${lb}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${path} ${r.status}`);
  return (await r.json()) as Record<string, string>;
};
const tokenFor = async (u: string) => (await post("/auth/dev-token", { sub: u, name: u })).token;
const { id } = await post("/docs", { title: "trace", linkAccess: "edit" }, await tokenFor("trace-a"));

const mk = (user: string) => {
  const doc = new Y.Doc();
  const p = new CollabProvider({ url: `ws://${lb}`, docId: id, doc, tokenProvider: () => tokenFor(user), WebSocketImpl: WebSocket as unknown as WebSocketCtor, tokenInQuery: false });
  p.connect();
  return { doc, p };
};
const a = mk("trace-a");
let b = mk("trace-b");
for (let i = 0; i < 50 && !(a.p.synced && b.p.synced); i++) await sleep(100);
// Round robin: reconnect B until it sits on another gateway, otherwise there is no Redis hop to trace.
for (let tries = 0; a.p.gatewayId === b.p.gatewayId && tries < 20; tries++) {
  b.p.destroy(); b = mk("trace-b");
  for (let i = 0; i < 50 && !b.p.synced; i++) await sleep(100);
}
if (a.p.gatewayId === b.p.gatewayId) throw new Error("both clients on the same gateway; start with scripts/up.sh 2 rr obs");

const tracing = new Tracing("collab-client", "trace-one-edit", { url: `http://${otlp}` });
const root = tracing.root("client.edit", { "gateway.id": a.p.gatewayId, doc: id })!;
let update!: Uint8Array;
a.doc.once("update", (u: Uint8Array) => { update = u; });
// origin = provider: the provider's own update handler ignores it, so the edit goes out once, WITH the traceparent.
a.doc.transact(() => a.doc.getText("t").insert(0, "one traced edit"), a.p);
const got = new Promise<string>((resolve) => b.p.on("traced", resolve));
const acked = new Promise<void>((resolve) => a.p.on("acked", () => resolve()));
a.p.sendTracedEdit(update, root.traceparent);

const tp = await Promise.race([got, sleep(5000).then(() => { throw new Error("client B never received the traced update"); })]);
const t0 = performance.timeOrigin + performance.now();
tracing.start("client.apply", tp, { "gateway.id": b.p.gatewayId, doc: id }, t0 - 0.05)!.end();
await acked;
root.end();
await tracing.shutdown(); // flushes the batch exporter
a.p.destroy(); b.p.destroy();

const traceId = root.traceparent.split("-")[1];
let trace: { data: Array<{ spans: Array<Record<string, any>>; processes: Record<string, any> }> } | null = null; // eslint-disable-line @typescript-eslint/no-explicit-any
for (let i = 0; i < 40; i++) { // gateways flush every 500 ms
  const r = await fetch(`http://${jaeger}/api/traces/${traceId}`);
  if (r.ok) { const j = await r.json(); if (j.data?.[0]?.spans?.length >= 7) { trace = j; break; } }
  await sleep(500);
}
if (!trace) throw new Error(`trace ${traceId} not found in Jaeger`);
const t = trace.data[0];
fs.mkdirSync("results", { recursive: true });
fs.writeFileSync("results/trace-edit.json", JSON.stringify(trace, null, 1));

const procOf = (s: Record<string, any>) => t.processes[s.processID]; // eslint-disable-line @typescript-eslint/no-explicit-any
const spans = [...t.spans].sort((x, y) => x.startTime - y.startTime);
const base = spans[0].startTime;
const depth = (s: Record<string, any>): number => { // eslint-disable-line @typescript-eslint/no-explicit-any
  const ref = s.references?.find((r: any) => r.refType === "CHILD_OF"); // eslint-disable-line @typescript-eslint/no-explicit-any
  const parent = ref && t.spans.find((p) => p.spanID === ref.spanID);
  return parent ? 1 + depth(parent) : 0;
};
const gws = new Set<string>();
const lines = spans.map((s) => {
  const proc = procOf(s);
  const gw = s.tags.find((x: any) => x.key === "gateway.id")?.value as string | undefined; // eslint-disable-line @typescript-eslint/no-explicit-any
  if (gw && proc.serviceName === "collab-gateway") gws.add(gw);
  return `${"  ".repeat(depth(s))}${s.operationName.padEnd(24)} ${proc.serviceName.padEnd(15)} ${(gw ?? "").padEnd(14)} +${((s.startTime - base) / 1000).toFixed(1)} ms  dur ${(s.duration / 1000).toFixed(2)} ms`;
});
const header = `trace ${traceId}: ${spans.length} spans, gateways ${[...gws].join(" + ")}\n`;
fs.writeFileSync("results/trace-edit.txt", header + lines.join("\n") + "\n");
console.log(header + lines.join("\n"));
process.exit(spans.length >= 6 && gws.size >= 2 ? 0 : 1);
