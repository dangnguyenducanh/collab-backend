// B4: which gateway does HAProxy pick? Usage: tsx scripts/check-lb.ts <rr|hash> [host:port]
// rr   : two connections to one document land on different gateways in >= 1 of 20 attempts.
// hash : every connection for one document lands on the same gateway (10 documents x 20 connections)
//        and the documents spread over >= 3 of the 4 gateways.
// Writes results/lb-check-<mode>.json and exits non-zero on failure.
import fs from "node:fs";
import WebSocket from "ws";
import { decoder, readHello, readType, MSG_HELLO } from "../src/protocol.js";

const mode = process.argv[2];
if (mode !== "rr" && mode !== "hash") { console.error("usage: check-lb.ts <rr|hash> [host:port]"); process.exit(2); }
const base = process.argv[3] ?? "127.0.0.1:18741";

async function api(path: string, body: unknown, token?: string) {
  const r = await fetch(`http://${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${path} ${r.status}`);
  return r.json() as Promise<Record<string, string>>;
}

/** Open a socket, return the gateway id from HELLO; keep the socket open until closeAll(). */
const open: WebSocket[] = [];
function gatewayOf(docId: string, token: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${base}/ws/${docId}`, { headers: { authorization: `Bearer ${token}` } });
    open.push(ws);
    ws.on("message", (data: Buffer) => {
      const d = decoder(new Uint8Array(data));
      if (readType(d) === MSG_HELLO) resolve(readHello(d).gatewayId);
    });
    ws.on("error", reject);
    setTimeout(() => reject(new Error("no HELLO")), 5000);
  });
}

const { token } = await api("/auth/dev-token", { sub: "lbcheck", name: "lbcheck" });
const result: Record<string, unknown> = { mode, base };
let ok = false;

if (mode === "rr") {
  let different = 0;
  const seen = new Set<string>();
  for (let i = 0; i < 20; i++) {
    const { id } = await api("/docs", { title: "lb", linkAccess: "edit" }, token);
    const [a, b] = [await gatewayOf(id, token), await gatewayOf(id, token)];
    seen.add(a); seen.add(b);
    if (a !== b) different++;
  }
  Object.assign(result, { attempts: 20, different_gateway_attempts: different, gateways_seen: [...seen].sort() });
  ok = different >= 1;
} else {
  const perDoc: Record<string, string[]> = {};
  let stable = true;
  for (let d = 0; d < 10; d++) {
    const { id } = await api("/docs", { title: "lb", linkAccess: "edit" }, token);
    const gws = new Set<string>();
    for (let c = 0; c < 20; c++) gws.add(await gatewayOf(id, token));
    perDoc[id] = [...gws];
    if (gws.size !== 1) stable = false;
  }
  const used = new Set(Object.values(perDoc).flat());
  Object.assign(result, { docs: 10, connections_per_doc: 20, every_doc_on_one_gateway: stable, gateways_used: [...used].sort(), gateways_used_count: used.size });
  ok = stable && used.size >= 3;
}
open.forEach((w) => w.terminate());
result.pass = ok;
fs.mkdirSync("results", { recursive: true });
fs.writeFileSync(`results/lb-check-${mode}.json`, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result));
process.exit(ok ? 0 : 1);
