import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Gateway } from "../../src/server/gateway.js";
import { client, dbUrl, newDoc, sleep, startGw, waitFor } from "../helpers.js";

/**
 * Found by the gateway-kill test on 4 gateways (results/failure/before-fix): an update is published to Redis BEFORE it is
 * committed (D17). A room that opens on another gateway between the publish and the commit subscribes too late for the
 * publish and reads Postgres too early for the commit, so it never learns the update and everything built on it stays
 * pending. The fix: a fresh room sends its state vector over the bus and peers answer with what it lacks.
 * The test freezes the commit with an exclusive advisory lock, which makes the window as long as I like.
 */
describe("IT10 room opened between publish and commit", () => {
  let gws: Gateway[];
  beforeAll(async () => { gws = await Promise.all([startGw(), startGw()]); });
  afterAll(async () => { await Promise.all(gws.map((g) => g.stop())); });

  async function frozenCommit(docId: string) {
    const locker = new pg.Client({ connectionString: dbUrl() });
    await locker.connect();
    await locker.query("SELECT pg_advisory_lock(hashtextextended($1::text, 0))", [docId]); // append_updates() takes it shared
    return { release: async () => { await locker.query("SELECT pg_advisory_unlock(hashtextextended($1::text, 0))", [docId]); await locker.end(); } };
  }

  it("a late room still receives an update that was published but is not committed yet (insert and delete)", async () => {
    const docId = await newDoc(gws[0]);
    const a = client(gws[0], docId, "author");
    await waitFor(() => a.provider.synced, 5000, "synced");
    a.text.insert(0, "committed ");
    expect(await a.provider.whenIdle(5000)).toBe(true); // this one is in Postgres

    const lock = await frozenCommit(docId);
    try {
      a.text.insert(a.text.length, "in-flight"); // published to Redis, commit frozen
      a.text.delete(0, 4); // a delete-only update: it has no new clock range, only a delete set
      await sleep(100);
      expect(a.provider.pending.size).toBe(2);
      // the room on gateway 1 opens now: it subscribes after the publishes and reads Postgres without them
      const b = client(gws[1], docId, "late");
      await waitFor(() => b.provider.synced, 5000, "late client synced");
      await waitFor(() => b.text.toString() === a.text.toString(), 3000, "late room learns the unacknowledged updates from its peer");
      expect(b.text.toString()).toBe("itted in-flight");
      b.provider.destroy();
    } finally {
      await lock.release();
    }
    expect(await a.provider.whenIdle(10_000)).toBe(true);
    expect(await gws[0].store.text(docId)).toBe("itted in-flight");
    a.provider.destroy();
  });
});
