// End-to-end smoke through the load balancer: two real clients (until they sit on different gateways),
// one types, the other converges, the text endpoint (Postgres only) agrees. Usage: tsx scripts/smoke.ts [host:port]
import WebSocket from "ws";
import * as Y from "yjs";
import { CollabProvider, type WebSocketCtor } from "../src/client/provider.js";

const base = process.argv[2] ?? "127.0.0.1:18741";
const post = async (path: string, body: unknown, token?: string) => {
  const r = await fetch(`http://${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${path} ${r.status}`);
  return (await r.json()) as Record<string, string>;
};
const tokenFor = async (u: string) => (await post("/auth/dev-token", { sub: u, name: u })).token;
const { id } = await post("/docs", { title: "smoke", linkAccess: "edit" }, await tokenFor("smoke-a"));

const mk = (user: string) => {
  const doc = new Y.Doc();
  const p = new CollabProvider({ url: `ws://${base}`, docId: id, doc, tokenProvider: () => tokenFor(user), WebSocketImpl: WebSocket as unknown as WebSocketCtor, tokenInQuery: false });
  p.connect();
  return { doc, p };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let a = mk("smoke-a"), b = mk("smoke-b");
for (let i = 0; i < 30 && !(a.p.synced && b.p.synced); i++) await sleep(100);
for (let tries = 0; a.p.gatewayId === b.p.gatewayId && tries < 20; tries++) { // round robin: reconnect b until it differs
  b.p.destroy(); b = mk("smoke-b");
  for (let i = 0; i < 30 && !b.p.synced; i++) await sleep(100);
}
a.doc.getText("t").insert(0, "hello through haproxy");
const ok = await a.p.whenIdle(5000);
for (let i = 0; i < 50 && b.doc.getText("t").toString() !== "hello through haproxy"; i++) await sleep(100);
const text = ((await (await fetch(`http://${base}/docs/${id}/text`, { headers: { authorization: `Bearer ${await tokenFor("smoke-a")}` } })).json()) as { text: string }).text;
const result = { gateways: [a.p.gatewayId, b.p.gatewayId], acked: ok, peer_text: b.doc.getText("t").toString(), postgres_text: text };
console.log(JSON.stringify(result));
a.p.destroy(); b.p.destroy();
const pass = ok && result.peer_text === "hello through haproxy" && text === result.peer_text && a.p.gatewayId !== b.p.gatewayId;
process.exit(pass ? 0 : 1);
