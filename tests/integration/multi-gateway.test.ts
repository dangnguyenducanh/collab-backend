import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import pg from "pg";
import * as Y from "yjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verify } from "../../scripts/verify.js";
import type { Gateway } from "../../src/server/gateway.js";
import { Store } from "../../src/server/store.js";
import { ackedItems, client, counter, dbUrl, newDoc, randomEdit, rng, sleep, startGw, waitFor, type TestClient } from "../helpers.js";

const allEqual = (cs: TestClient[]) => new Set(cs.map((c) => c.text.toString())).size === 1;
const text = (c: TestClient) => c.text.toString();

describe("IT6 fan-out across gateways", () => {
  let gws: Gateway[];
  beforeAll(async () => { gws = await Promise.all([startGw(), startGw(), startGw()]); });
  afterAll(async () => { await Promise.all(gws.map((g) => g.stop())); });

  it("clients on 3 gateways see each other's edits in < 1 s and share awareness", async () => {
    const docId = await newDoc(gws[0]);
    const cs = gws.map((g, i) => client(g, docId, `u${i}`));
    await waitFor(() => cs.every((c) => c.provider.synced), 5000, "synced");
    expect(new Set(cs.map((c) => c.provider.gatewayId)).size).toBe(3);

    const t0 = Date.now();
    cs[0].text.insert(0, "from-0 ");
    await waitFor(() => cs.every((c) => text(c) === "from-0 "), 1000, "edit reaches all gateways");
    expect(Date.now() - t0).toBeLessThan(1000);

    cs[2].awareness.setLocalStateField("cursor", { anchor: 3, head: 3 });
    await waitFor(() => cs.every((c) => (c.awareness.getStates().get(cs[2].doc.clientID) as { cursor?: unknown } | undefined)?.cursor !== undefined), 1000, "awareness across gateways");
    const names = (c: TestClient) => [...c.awareness.getStates().values()].map((s) => (s as { user?: { name: string } }).user?.name).sort().join();
    await waitFor(() => cs.every((c) => names(c) === "u0,u1,u2"), 1000, "all three present everywhere");
    cs.forEach((c) => c.provider.destroy());
  });

  it("converges after 2,000 concurrent random edits spread over 3 gateways", async () => {
    const docId = await newDoc(gws[0]);
    const cs = [0, 0, 1, 1, 2, 2].map((g, i) => client(gws[g], docId, `w${i}`));
    await waitFor(() => cs.every((c) => c.provider.synced), 5000, "synced");
    const r = rng(99);
    await Promise.all(cs.map(async (c, i) => {
      for (let k = 0; k < 334; k++) { randomEdit(c.text, r, `w${i}.`); if (k % 9 === 0) await sleep(Math.floor(r() * 4)); }
    }));
    for (const c of cs) expect(await c.provider.whenIdle(30_000)).toBe(true);
    await waitFor(() => allEqual(cs), 15_000, "texts equal");
    expect(text(cs[0])).toBe(await gws[0].store.text(docId));
    cs.forEach((c) => c.provider.destroy());
  });

  it("a gateway that opens a room later loads state from Postgres and still receives live edits", async () => {
    const docId = await newDoc(gws[0]);
    const a = client(gws[0], docId, "early");
    await waitFor(() => a.provider.synced, 5000, "synced");
    a.text.insert(0, "before ");
    expect(await a.provider.whenIdle(5000)).toBe(true);
    const b = client(gws[1], docId, "late");
    await waitFor(() => b.provider.synced && text(b) === "before ", 5000, "late joiner has history");
    a.text.insert(a.text.length, "after");
    await waitFor(() => text(b) === "before after", 2000, "live edit");
    a.provider.destroy(); b.provider.destroy();
  });
});

describe("IT7 compaction", () => {
  it("1,200 appends with COMPACT_EVERY=500 leave < 500 log rows, a snapshot, and an identical reload", async () => {
    const gw = await startGw({ compactEvery: 500, rateLimitPerSec: 1e6, rateLimitBurst: 1e6 });
    const docId = await newDoc(gw);
    const a = client(gw, docId, "typist");
    await waitFor(() => a.provider.synced, 5000, "synced");
    for (let i = 0; i < 1200; i++) a.text.insert(a.text.length, `${i},`);
    expect(await a.provider.whenIdle(30_000)).toBe(true);
    // The burst is processed before the first compaction starts, so one compaction may cover all of it.
    await waitFor(async () => (await counter(gw, "collab_compactions_total", { result: "compacted" })) >= 1, 10_000, "a compaction");
    const count = async () => (await gw.store.pool.query("SELECT count(*)::int AS n FROM doc_updates WHERE doc_id = $1", [docId])).rows[0].n as number;
    await waitFor(async () => (await count()) < 500, 10_000, "log below 500 rows");
    const rows = { rows: [{ n: await count() }] };
    const snap = await gw.store.pool.query("SELECT upto_seq FROM doc_snapshots WHERE doc_id = $1", [docId]);
    expect(rows.rows[0].n).toBeLessThan(500);
    expect(Number(snap.rows[0].upto_seq)).toBeGreaterThan(0);
    const expected = text(a);
    a.provider.destroy();
    await gw.stop();
    const g2 = await startGw();
    const b = client(g2, docId, "reader");
    await waitFor(() => b.provider.synced, 5000, "synced");
    expect(text(b)).toBe(expected);
    expect(await g2.store.text(docId)).toBe(expected);
    b.provider.destroy();
    await g2.stop();
  });

  it("20+ compactions during 5,000 concurrent appends from 4 gateways: verifier finds 0 missing acknowledged items", async () => {
    const cfg = { compactEvery: 100, rateLimitPerSec: 1e6, rateLimitBurst: 1e6 };
    const gws = await Promise.all([1, 2, 3, 4].map(() => startGw(cfg)));
    const docId = await newDoc(gws[0]);
    const cs = gws.map((g, i) => client(g, docId, `s${i}`));
    await waitFor(() => cs.every((c) => c.provider.synced), 5000, "synced");
    const r = rng(5);
    await Promise.all(cs.map(async (c, i) => {
      for (let k = 0; k < 1250; k++) {
        randomEdit(c.text, r, `${i}:`);
        if (k % 10 === 0) await sleep(60); // ~7.5 s of writing: compactions take tens of ms and run one at a time per gateway
      }
    }));
    for (const c of cs) expect(await c.provider.whenIdle(60_000)).toBe(true);
    await waitFor(() => allEqual(cs), 20_000, "texts equal");
    await sleep(500); // let in-flight compactions finish

    const acked = cs.flatMap((c) => c.acked.flatMap((a) => ackedItems(docId, a.update)));
    const store = new Store(dbUrl(), { max: 2, queryTimeoutMs: 30_000 });
    const result = await verify(store, acked);
    expect(result.acked_items).toBeGreaterThan(5000);
    expect(result.missing).toBe(0);
    expect(await store.text(docId)).toBe(text(cs[0]));
    let compactions = 0;
    for (const g of gws) compactions += await counter(g, "collab_compactions_total", { result: "compacted" });
    expect(compactions).toBeGreaterThanOrEqual(20);
    await store.close();
    cs.forEach((c) => c.provider.destroy());
    await Promise.all(gws.map((g) => g.stop()));
  });

  it("deterministic lock test: a compaction cannot run past an uncommitted lower seq (and loses nothing once it commits)", async () => {
    const store = new Store(dbUrl(), { max: 3, queryTimeoutMs: 10_000 });
    const docId = randomUUID();
    const mk = (s: string) => { const d = new Y.Doc(); d.getText("t").insert(0, s); return Y.encodeStateAsUpdate(d); };
    const [u1, u2] = [mk("first"), mk("second")];
    const holder = new pg.Client({ connectionString: dbUrl() });
    await holder.connect();
    await holder.query("BEGIN");
    await holder.query("SELECT append_updates($1::uuid[], $2::bytea[], 'x')", [[docId], [Buffer.from(u1)]]); // seq allocated, NOT committed
    await store.appendBatch([docId], [u2], "y"); // a HIGHER seq commits meanwhile
    const during = await store.compact(docId); // must wait for the shared lock of the open transaction, then give up (lock_timeout 2 s)
    expect(during.result).toBe("locked");
    await holder.query("COMMIT");
    await holder.end();
    const after = await store.compact(docId);
    expect(after).toEqual({ result: "compacted", rows: 2 });
    const doc = new Y.Doc();
    const { state, updates } = await store.loadDoc(docId);
    Y.applyUpdate(doc, state!); updates.forEach((u) => Y.applyUpdate(doc, u));
    expect(doc.getText("t").toString().length).toBe("first".length + "second".length); // both rows survived
    await store.close();
  });

  it("negative control: deleting one committed log row makes the verifier report exactly that item", async () => {
    const gw = await startGw();
    const docId = await newDoc(gw);
    const a = client(gw, docId, "w");
    await waitFor(() => a.provider.synced, 5000, "synced");
    for (const s of ["one ", "two ", "three"]) { a.text.insert(a.text.length, s); expect(await a.provider.whenIdle(5000)).toBe(true); }
    const acked = a.acked.flatMap((x) => ackedItems(docId, x.update));
    const store = new Store(dbUrl(), { max: 1, queryTimeoutMs: 5000 });
    expect((await verify(store, acked)).missing).toBe(0);
    await store.pool.query("DELETE FROM doc_updates WHERE seq = (SELECT max(seq) FROM doc_updates WHERE doc_id = $1)", [docId]);
    const bad = await verify(store, acked);
    expect(bad.missing).toBe(1);
    await store.close(); a.provider.destroy(); await gw.stop();
  });
});

const redisUp = (() => { try { return execFileSync("docker", ["ps", "--filter", "name=collab-backend-redis-1", "--format", "{{.Names}}"]).toString().includes("collab-backend-redis-1"); } catch { return false; } })();
if (!redisUp) console.warn("IT8 SKIPPED: container collab-backend-redis-1 is not running");

describe.skipIf(!redisUp)("IT8 Redis outage", () => {
  it("docker restart of Redis during editing on two gateways: all clients converge within 10 s, 0 missing", async () => {
    const gws = await Promise.all([startGw(), startGw()]);
    const docIds = [await newDoc(gws[0]), await newDoc(gws[0])];
    const cs = docIds.flatMap((d) => [0, 0, 1, 1].map((g, i) => ({ d, c: client(gws[g], d, `r${i}`) })));
    await waitFor(() => cs.every((x) => x.c.provider.synced), 5000, "synced");
    let editing = true;
    const r = rng(8);
    const loop = Promise.all(cs.map(async (x, i) => { while (editing) { randomEdit(x.c.text, r, `${i}.`); await sleep(20 + Math.floor(r() * 20)); } }));
    await sleep(1000);
    const t0 = Date.now();
    execFileSync("docker", ["restart", "-t", "1", "collab-backend-redis-1"]);
    await sleep(2500); // keep editing while Redis is back but subscribers have not necessarily reconnected
    editing = false;
    await loop;
    for (const x of cs) expect(await x.c.provider.whenIdle(30_000)).toBe(true);
    for (const d of docIds) await waitFor(() => allEqual(cs.filter((x) => x.d === d).map((x) => x.c)), 10_000, `doc ${d} converges`);
    console.log(`IT8: converged ${Date.now() - t0} ms after the restart began`);

    const acked = cs.flatMap((x) => x.c.acked.flatMap((a) => ackedItems(x.d, a.update)));
    const store = new Store(dbUrl(), { max: 2, queryTimeoutMs: 30_000 });
    const res = await verify(store, acked);
    expect(res.missing).toBe(0);
    expect(res.acked_items).toBeGreaterThan(100);
    for (const d of docIds) expect(await store.text(d)).toBe(text(cs.find((x) => x.d === d)!.c));
    const catchups = (await counter(gws[0], "collab_catchups_total")) + (await counter(gws[1], "collab_catchups_total"));
    expect(catchups).toBeGreaterThan(0);
    await store.close();
    cs.forEach((x) => x.c.provider.destroy());
    await Promise.all(gws.map((g) => g.stop()));
  });
});
