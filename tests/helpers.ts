import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Awareness } from "y-protocols/awareness";
import WebSocket from "ws";
import * as Y from "yjs";
import { CollabProvider, type WebSocketCtor } from "../src/client/provider.js";
import { signToken } from "../src/server/auth.js";
import { Gateway } from "../src/server/gateway.js";
import type { Tracing } from "../src/server/tracing.js";

export const JWT_SECRET = "test-secret-test-secret-test-secret";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Postgres of the compose project (127.0.0.1:18742); the password lives in the gitignored .env. */
export function dbUrl(): string {
  if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
  const env = fs.existsSync(path.join(root, ".env")) ? fs.readFileSync(path.join(root, ".env"), "utf8") : "";
  const pw = /^PG_PASSWORD=(.*)$/m.exec(env)?.[1] ?? "collab";
  return `postgres://collab:${pw}@127.0.0.1:18742/collab`;
}
export const redisUrl = () => process.env.TEST_REDIS_URL ?? "redis://127.0.0.1:18743";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(cond: () => boolean | Promise<boolean>, timeoutMs = 5000, what = "condition") {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await cond()) return;
    await sleep(15);
  }
  throw new Error(`timeout waiting for ${what}`);
}

let gwCounter = 0;
export async function startGw(over: Record<string, unknown> = {}, logDest?: NodeJS.WritableStream, tracing?: Tracing) {
  return Gateway.start({
    port: 0, gatewayId: `gw${++gwCounter}`, jwtSecret: JWT_SECRET, databaseUrl: dbUrl(), redisUrl: redisUrl(),
    authDevLogin: true, logLevel: process.env.TEST_LOG ?? "silent", roomIdleMs: 30_000, ...over,
  }, logDest, tracing);
}

export const token = (sub: string, name = sub, ttl = 3600) => signToken(JWT_SECRET, sub, name, ttl);

export async function newDoc(gw: Gateway, owner = "owner", linkAccess: "none" | "view" | "edit" = "edit") {
  const d = await gw.store.createDoc(randomUUID(), "t", owner, linkAccess);
  return d.id;
}

export interface TestClient { doc: Y.Doc; provider: CollabProvider; awareness: Awareness; text: Y.Text; acked: Array<{ seq: number; update: Uint8Array }> }

export function client(gw: Gateway, docId: string, user: string, opts: { reconnect?: boolean; url?: string; tokenTtl?: number } = {}): TestClient {
  const doc = new Y.Doc();
  const awareness = new Awareness(doc);
  awareness.setLocalState({ user: { name: user } });
  const provider = new CollabProvider({
    url: opts.url ?? `ws://127.0.0.1:${gw.port}`, docId, doc, awareness,
    tokenProvider: () => token(user, user, opts.tokenTtl ?? 3600),
    WebSocketImpl: WebSocket as unknown as WebSocketCtor, tokenInQuery: false, reconnect: opts.reconnect ?? true,
  });
  const acked: TestClient["acked"] = [];
  provider.on("acked", (seq: number, update: Uint8Array) => acked.push({ seq, update }));
  provider.connect();
  return { doc, provider, awareness, text: doc.getText("t"), acked };
}

/** Deterministic PRNG so a failing random test can be replayed. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One random insert or delete at a random position of `text`. */
export function randomEdit(text: Y.Text, r: () => number, tag: string) {
  const len = text.length;
  if (len > 5 && r() < 0.3) {
    const pos = Math.floor(r() * (len - 1));
    text.delete(pos, Math.min(1 + Math.floor(r() * 3), len - pos));
  } else {
    text.insert(Math.floor(r() * (len + 1)), `${tag}${Math.floor(r() * 1000)} `);
  }
}

/** Raw WebSocket to a gateway, for protocol-level tests (close codes, HTTP status). */
export function rawWs(gw: Gateway, docId: string, tok?: string, via: "header" | "query" = "header") {
  const base = `ws://127.0.0.1:${gw.port}/ws/${docId}`;
  if (via === "query") return new WebSocket(tok ? `${base}?token=${tok}` : base);
  return new WebSocket(base, { headers: tok ? { authorization: `Bearer ${tok}` } : {} });
}

/** Resolves with the HTTP status of a refused upgrade, or 101 if the socket opened (then closes it). */
export function upgradeStatus(ws: WebSocket): Promise<number> {
  return new Promise((resolve) => {
    ws.on("unexpected-response", (_req, res) => { resolve(res.statusCode ?? 0); ws.terminate(); });
    ws.on("open", () => { resolve(101); ws.close(); });
    ws.on("error", () => {});
  });
}

/** The Yjs ids inside one acknowledged update: what the verifier must find in Postgres. */
export function ackedItems(doc: string, update: Uint8Array) {
  const d = Y.decodeUpdate(update);
  const items: Array<{ doc: string; client: number; clock: number; len: number; del?: boolean }> = [];
  for (const s of d.structs) if ("content" in s) items.push({ doc, client: s.id.client, clock: s.id.clock, len: s.length });
  for (const [client, ranges] of d.ds.clients) for (const r of ranges) items.push({ doc, client, clock: r.clock, len: r.len, del: true });
  return items;
}

/** Sum of one labelled counter value from a gateway's registry, e.g. compactions{result="compacted"}. */
export async function counter(gw: Gateway, name: string, labels: Record<string, string> = {}): Promise<number> {
  const m = (await gw.metrics.registry.getMetricsAsJSON()).find((x) => x.name === name);
  if (!m) return 0;
  return (m.values as Array<{ value: number; labels: Record<string, string> }>)
    .filter((v) => Object.entries(labels).every(([k, val]) => v.labels[k] === val))
    .reduce((a, v) => a + v.value, 0);
}
