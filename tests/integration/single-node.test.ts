import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { CLOSE, encodeEdit } from "../../src/protocol.js";
import { Store } from "../../src/server/store.js";
import type { Gateway } from "../../src/server/gateway.js";
import { client, dbUrl, newDoc, randomEdit, rawWs, rng, sleep, startGw, token, upgradeStatus, waitFor } from "../helpers.js";

let gw: Gateway;
beforeAll(async () => { gw = await startGw(); });
afterAll(async () => { await gw.stop(); });

const httpText = async (g: Gateway, docId: string, user = "owner") => {
  const r = await fetch(`http://127.0.0.1:${g.port}/docs/${docId}/text`, { headers: { authorization: `Bearer ${await token(user)}` } });
  expect(r.status).toBe(200);
  return ((await r.json()) as { text: string }).text;
};

describe("IT0 storage", () => {
  it("bytea[] round trip through append_updates keeps every byte", async () => {
    const store = new Store(dbUrl(), { max: 2, queryTimeoutMs: 5000 });
    const doc = randomUUID();
    const blobs = [new Uint8Array([0, 1, 2, 255, 254, 92, 34, 39]), new Uint8Array(0), Uint8Array.from({ length: 5000 }, (_, i) => i % 256)];
    await store.appendBatch([doc, doc, doc], blobs, "t");
    const r = await store.pool.query<{ update: Buffer }>("SELECT update FROM doc_updates WHERE doc_id = $1 ORDER BY seq", [doc]);
    expect(r.rows.map((x) => [...x.update])).toEqual(blobs.map((b) => [...b]));
    await store.close();
  });
});

describe("IT1 convergence", () => {
  it("5 clients, 2,000 seeded random concurrent inserts/deletes: identical texts, equal to Postgres", async () => {
    const docId = await newDoc(gw);
    const clients = Array.from({ length: 5 }, (_, i) => client(gw, docId, `u${i}`));
    await waitFor(() => clients.every((c) => c.provider.synced), 10_000, "all synced");
    const r = rng(1234);
    await Promise.all(clients.map(async (c, i) => {
      for (let k = 0; k < 400; k++) {
        randomEdit(c.text, r, `c${i}.`);
        if (k % 7 === 0) await sleep(Math.floor(r() * 4));
      }
    }));
    for (const c of clients) expect(await c.provider.whenIdle(30_000)).toBe(true);
    await waitFor(() => new Set(clients.map((c) => c.text.toString())).size === 1, 15_000, "texts equal");
    const fromPg = await gw.store.text(docId);
    expect(clients[0].text.toString()).toBe(fromPg);
    expect(await httpText(gw, docId)).toBe(fromPg);
    expect(fromPg.length).toBeGreaterThan(500);
    clients.forEach((c) => c.provider.destroy());
  });
});

describe("IT2 persistence", () => {
  it("a new gateway on the same database serves the identical text (state rebuilt from Postgres only)", async () => {
    const g1 = await startGw();
    const docId = await newDoc(g1);
    const a = client(g1, docId, "alice");
    await waitFor(() => a.provider.synced, 5000, "synced");
    a.text.insert(0, "persist me ");
    a.text.insert(a.text.length, "é中文");
    expect(await a.provider.whenIdle(5000)).toBe(true);
    a.provider.destroy();
    await g1.stop();

    const g2 = await startGw();
    const b = client(g2, docId, "bob");
    await waitFor(() => b.provider.synced, 5000, "synced");
    expect(b.text.toString()).toBe("persist me é中文");
    b.provider.destroy();
    await g2.stop();
  });

  it("an acknowledged edit survives a crash of the gateway (no flush, no compaction)", async () => {
    const g1 = await startGw();
    const docId = await newDoc(g1);
    const a = client(g1, docId, "alice", { reconnect: false });
    await waitFor(() => a.provider.synced, 5000, "synced");
    for (let i = 0; i < 20; i++) a.text.insert(a.text.length, `${i};`);
    expect(await a.provider.whenIdle(5000)).toBe(true);
    const expected = a.text.toString();
    await g1.kill();
    const store = new Store(dbUrl(), { max: 1, queryTimeoutMs: 5000 });
    expect(await store.text(docId)).toBe(expected);
    await store.close();
    a.provider.destroy();
  });
});

describe("IT3 auth and access", () => {
  it("rejects missing, forged and expired tokens with 401, no access with 403, unknown document with 404", async () => {
    const docId = await newDoc(gw, "owner", "none");
    expect(await upgradeStatus(rawWs(gw, docId))).toBe(401);
    expect(await upgradeStatus(rawWs(gw, docId, "not.a.jwt"))).toBe(401);
    const { signToken } = await import("../../src/server/auth.js");
    const forged = await signToken("another-secret-another-secret-xx", "owner", "owner");
    expect(await upgradeStatus(rawWs(gw, docId, forged))).toBe(401);
    expect(await upgradeStatus(rawWs(gw, docId, await token("owner", "owner", -30)))).toBe(401);
    expect(await upgradeStatus(rawWs(gw, docId, await token("stranger")))).toBe(403);
    expect(await upgradeStatus(rawWs(gw, randomUUID(), await token("owner")))).toBe(404);
    expect(await upgradeStatus(rawWs(gw, docId, await token("owner")))).toBe(101);
    // the browser path: token in the query string
    expect(await upgradeStatus(rawWs(gw, docId, await token("owner"), "query"))).toBe(101);
  });

  it("honours link access, members and roles; a viewer's EDIT closes the socket with 4403", async () => {
    const view = await newDoc(gw, "owner", "view");
    const edit = await newDoc(gw, "owner", "edit");
    // link=view: anyone can open, but only as a viewer
    const v = rawWs(gw, view, await token("reader"));
    await new Promise((r) => v.on("open", r));
    const closed = new Promise<number>((r) => v.on("close", (c) => r(c)));
    v.send(encodeEdit(1, "", Y.encodeStateAsUpdate(new Y.Doc())));
    expect(await closed).toBe(CLOSE.FORBIDDEN);
    // link=edit: an editor, edits flow
    const a = client(gw, edit, "anyone");
    await waitFor(() => a.provider.synced && a.provider.role === 1, 5000, "editor");
    // member role beats link level: "none" doc, owner grants viewer to bob over REST
    const priv = await newDoc(gw, "owner", "none");
    const put = await fetch(`http://127.0.0.1:${gw.port}/docs/${priv}/members/bob`, {
      method: "PUT", headers: { authorization: `Bearer ${await token("owner")}`, "content-type": "application/json" }, body: JSON.stringify({ role: "viewer" }),
    });
    expect(put.status).toBe(200);
    const bob = client(gw, priv, "bob");
    await waitFor(() => bob.provider.synced, 5000, "bob synced");
    expect(bob.provider.role).toBe(0);
    // only the owner may change members
    const bad = await fetch(`http://127.0.0.1:${gw.port}/docs/${priv}/members/eve`, {
      method: "PUT", headers: { authorization: `Bearer ${await token("bob")}`, "content-type": "application/json" }, body: JSON.stringify({ role: "editor" }),
    });
    expect(bad.status).toBe(403);
    a.provider.destroy(); bob.provider.destroy();
  });

  it("closes with 4401 when the token expires, and the provider reconnects with a fresh token", async () => {
    const docId = await newDoc(gw);
    const closes: number[] = [];
    const a = client(gw, docId, "shortlived", { tokenTtl: 2 });
    a.provider.on("close", (c: number) => closes.push(c));
    await waitFor(() => a.provider.synced, 5000, "synced");
    await waitFor(() => closes.includes(CLOSE.UNAUTHORIZED), 6000, "4401");
    await waitFor(() => a.provider.synced, 6000, "re-synced with a new token");
    a.provider.destroy();
  });

  it("dev token endpoint is closed when AUTH_DEV_LOGIN is off; REST needs a bearer token", async () => {
    const g = await startGw({ authDevLogin: false });
    const r = await fetch(`http://127.0.0.1:${g.port}/auth/dev-token`, { method: "POST", body: JSON.stringify({ sub: "x" }) });
    expect(r.status).toBe(404);
    await g.stop();
    const on = await fetch(`http://127.0.0.1:${gw.port}/auth/dev-token`, { method: "POST", body: JSON.stringify({ sub: "x y" }) });
    expect(on.status).toBe(400);
    expect((await fetch(`http://127.0.0.1:${gw.port}/docs`, { method: "POST", body: "{}" })).status).toBe(401);
  });
});

describe("IT3b limits", () => {
  it("text frames close with 1003, a flood closes with 4429, a frame over 1 MiB closes with 1009, garbage with 4400", async () => {
    const docId = await newDoc(gw);
    const t = await token("anyone");
    const closeCodeAfter = async (act: (ws: ReturnType<typeof rawWs>) => void) => {
      const ws = rawWs(gw, docId, t);
      await new Promise((r) => ws.on("open", r));
      const closed = new Promise<number>((r) => ws.on("close", (c) => r(c)));
      act(ws);
      return closed;
    };
    expect(await closeCodeAfter((ws) => ws.send("hello"))).toBe(CLOSE.UNSUPPORTED);
    expect(await closeCodeAfter((ws) => { for (let i = 0; i < 1000; i++) ws.send(new Uint8Array([9]), { binary: true }); })).toBe(CLOSE.RATE_LIMIT);
    expect(await closeCodeAfter((ws) => ws.send(encodeEdit(1, "", new Uint8Array(1 << 20 | 1)), { binary: true }))).toBe(1009); // ws maxPayload: refused before my code sees it
    expect(await closeCodeAfter((ws) => ws.send(encodeEdit(1, "", new Uint8Array([200, 1, 2, 3])), { binary: true }))).toBe(CLOSE.PROTOCOL);
    // a garbage EDIT must not have been persisted: the document is still empty
    expect(await gw.store.text(docId)).toBe("");
    const rows = await gw.store.pool.query("SELECT count(*)::int AS n FROM doc_updates WHERE doc_id = $1", [docId]);
    expect(rows.rows[0].n).toBe(0);
  });
});

describe("IT4 presence", () => {
  it("3 clients see each other's names and cursors within 1 s; leaving removes the entry within 1 s", async () => {
    const docId = await newDoc(gw);
    const cs = ["ann", "ben", "cy"].map((n) => client(gw, docId, n));
    await waitFor(() => cs.every((c) => c.provider.synced), 5000, "synced");
    cs.forEach((c, i) => c.awareness.setLocalStateField("cursor", { anchor: i, head: i + 1 }));
    const names = (c: (typeof cs)[0]) => [...c.awareness.getStates().values()].map((s) => (s as { user?: { name: string } }).user?.name).filter(Boolean).sort();
    await waitFor(() => cs.every((c) => names(c).join() === "ann,ben,cy"), 1000, "names visible");
    const cursorOfCy = (c: (typeof cs)[0]) => (c.awareness.getStates().get(cs[2].doc.clientID) as { cursor?: { anchor: number } } | undefined)?.cursor?.anchor;
    await waitFor(() => cursorOfCy(cs[0]) === 2 && cursorOfCy(cs[1]) === 2, 1000, "cursor visible");
    cs[2].provider.destroy(); // closes the socket
    await waitFor(() => names(cs[0]).join() === "ann,ben" && names(cs[1]).join() === "ann,ben", 1000, "cy removed");
    cs[0].provider.destroy(); cs[1].provider.destroy();
  });
});

describe("IT5 ack semantics", () => {
  it("broadcast happens before commit, the ACK only after: blocked by an exclusive lock on the document key", async () => {
    const docId = await newDoc(gw);
    const a = client(gw, docId, "writer");
    const b = client(gw, docId, "reader");
    await waitFor(() => a.provider.synced && b.provider.synced, 5000, "synced");

    const locker = new pg.Client({ connectionString: dbUrl() });
    await locker.connect();
    await locker.query("SELECT pg_advisory_lock(hashtextextended($1::text, 0))", [docId]); // same key append_updates() takes shared
    try {
      const t0 = Date.now();
      a.text.insert(0, "hello");
      await waitFor(() => b.text.toString() === "hello", 1000, "peer receives");
      expect(Date.now() - t0).toBeLessThan(100 + 50); // spec: within 100 ms (50 ms slack for a loaded host)
      await sleep(600);
      expect(a.provider.pending.size).toBe(1); // still unacknowledged after 600 ms
      expect(a.acked.length).toBe(0);
      const rows = await locker.query("SELECT count(*)::int AS n FROM doc_updates WHERE doc_id = $1", [docId]);
      expect(rows.rows[0].n).toBe(0); // nothing committed yet
    } finally {
      await locker.query("SELECT pg_advisory_unlock(hashtextextended($1::text, 0))", [docId]);
    }
    await waitFor(() => a.acked.length === 1, 5000, "ack after release");
    const rows = await locker.query("SELECT count(*)::int AS n FROM doc_updates WHERE doc_id = $1", [docId]);
    expect(rows.rows[0].n).toBeGreaterThanOrEqual(1);
    await locker.end();
    a.provider.destroy(); b.provider.destroy();
  });

  it("a client resends unacknowledged edits after reconnecting (at-least-once, idempotent)", async () => {
    const docId = await newDoc(gw);
    const a = client(gw, docId, "flaky");
    const b = client(gw, docId, "peer");
    await waitFor(() => a.provider.synced && b.provider.synced, 5000, "synced");
    a.provider.dropConnection();
    a.text.insert(0, "typed while offline");
    expect(a.provider.pending.size).toBeGreaterThan(0);
    expect(await a.provider.whenIdle(10_000)).toBe(true);
    await waitFor(() => b.text.toString() === "typed while offline", 5000, "peer converges");
    expect(await gw.store.text(docId)).toBe("typed while offline");
    a.provider.destroy(); b.provider.destroy();
  });
});
