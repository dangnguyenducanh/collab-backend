import * as Y from "yjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verify } from "../../scripts/verify.js";
import type { Gateway } from "../../src/server/gateway.js";
import { mergeRowsPerDoc } from "../../src/server/store.js";
import { ackedItems, client, counter, newDoc, randomEdit, rng, sleep, startGw, waitFor, type TestClient } from "../helpers.js";

const text = (c: TestClient) => c.text.toString();

describe("IT9 O1 batching (BATCH_MS)", () => {
  let gws: Gateway[];
  beforeAll(async () => { gws = await Promise.all([startGw({ batchMs: 20 }), startGw({ batchMs: 20 })]); });
  afterAll(async () => { await Promise.all(gws.map((g) => g.stop())); });

  it("converges after 2,000 random edits from 6 clients on 2 gateways, verifier 0 missing", async () => {
    const docId = await newDoc(gws[0]);
    const cs = [0, 0, 0, 1, 1, 1].map((g, i) => client(gws[g], docId, `b${i}`));
    await waitFor(() => cs.every((c) => c.provider.synced), 5000, "synced");
    const r = rng(7);
    await Promise.all(cs.map(async (c, i) => {
      for (let k = 0; k < 334; k++) { randomEdit(c.text, r, `b${i}.`); if (k % 7 === 0) await sleep(Math.floor(r() * 3)); }
    }));
    for (const c of cs) expect(await c.provider.whenIdle(30_000)).toBe(true);
    await waitFor(() => new Set(cs.map(text)).size === 1, 15_000, "texts equal");
    expect(text(cs[0])).toBe(await gws[0].store.text(docId));
    const items = cs.flatMap((c) => c.acked.flatMap((a) => ackedItems(docId, a.update)));
    expect(items.length).toBeGreaterThan(1000);
    expect((await verify(gws[0].store, items)).missing).toBe(0);
    cs.forEach((c) => c.provider.destroy());
  });

  it("sends fewer frames than updates (merged frames) and fewer log rows than edits", async () => {
    const docId = await newDoc(gws[0]);
    const cs = [0, 0, 0, 0].map((g, i) => client(gws[g], docId, `f${i}`));
    await waitFor(() => cs.every((c) => c.provider.synced), 5000, "synced");
    const out0 = await counter(gws[0], "collab_messages_total", { dir: "out", type: "sync" });
    const rows0 = await counter(gws[0], "collab_updates_persisted_total");
    for (let k = 0; k < 100; k++) { for (const c of cs) c.text.insert(c.text.length, `${k}.`); if (k % 10 === 0) await sleep(5); }
    for (const c of cs) expect(await c.provider.whenIdle(10_000)).toBe(true);
    const frames = (await counter(gws[0], "collab_messages_total", { dir: "out", type: "sync" })) - out0;
    const rows = (await counter(gws[0], "collab_updates_persisted_total")) - rows0;
    // 400 edits, 3 other local recipients each: 1,200 frames without batching.
    expect(frames).toBeLessThan(700);
    // Several same-document updates of one commit become one row (ack still per edit).
    const logRows = (await gws[0].store.pool.query("SELECT count(*)::int AS n FROM doc_updates WHERE doc_id = $1", [docId])).rows[0].n as number;
    expect(logRows).toBeLessThan(400);
    expect(rows).toBeGreaterThanOrEqual(400); // the counter counts queue entries; the row count is what shrank
    cs.forEach((c) => c.provider.destroy());
  });

  it("a lone author gets no frame back (its own edits are excluded from the merged frame)", async () => {
    const docId = await newDoc(gws[0]);
    const a = client(gws[0], docId, "solo");
    await waitFor(() => a.provider.synced, 5000, "synced");
    await sleep(100);
    const out0 = await counter(gws[0], "collab_messages_total", { dir: "out", type: "sync" });
    for (let k = 0; k < 50; k++) a.text.insert(a.text.length, `${k},`);
    expect(await a.provider.whenIdle(5000)).toBe(true);
    await sleep(60);
    expect((await counter(gws[0], "collab_messages_total", { dir: "out", type: "sync" })) - out0).toBe(0);
    a.provider.destroy();
  });

  it("the ACK waits for the flush that publishes the update (never earlier than BATCH_MS)", async () => {
    const docId = await newDoc(gws[0]);
    const a = client(gws[0], docId, "ackA");
    await waitFor(() => a.provider.synced, 5000, "synced");
    const t0 = performance.now();
    let ackAt = 0;
    a.provider.on("acked", () => { ackAt ||= performance.now(); });
    a.text.insert(0, "x");
    await waitFor(() => ackAt > 0, 5000, "ack");
    expect(ackAt - t0).toBeGreaterThanOrEqual(15); // commit alone takes about 5 ms; the flush is due after 20 ms
    a.provider.destroy();
  });
});

describe("mergeRowsPerDoc", () => {
  it("merges the updates of one document into one row and keeps other documents apart", () => {
    const d = new Y.Doc();
    const ups: Uint8Array[] = [];
    d.on("update", (u: Uint8Array) => ups.push(u));
    d.getText("t").insert(0, "a"); d.getText("t").insert(1, "b"); d.getText("t").insert(2, "c");
    const { docs, updates } = mergeRowsPerDoc(["x", "y", "x", "x"], [ups[0], ups[1], ups[2], new Uint8Array([0, 0])].slice(0, 4));
    expect(docs.slice().sort()).toEqual(["x", "y"]);
    const rowX = updates[docs.indexOf("x")];
    const fresh = new Y.Doc();
    Y.applyUpdate(fresh, rowX);
    Y.applyUpdate(fresh, updates[docs.indexOf("y")]);
    expect(fresh.getText("t").toString()).toBe("abc"); // x merged [a, c, empty] and y holds b
  });
  it("keeps the rows unmerged when a merge throws", () => {
    const { docs, updates } = mergeRowsPerDoc(["x", "x"], [new Uint8Array([255, 255, 255]), new Uint8Array([1, 2, 3])]);
    expect(docs).toEqual(["x", "x"]);
    expect(updates.length).toBe(2);
  });
});
