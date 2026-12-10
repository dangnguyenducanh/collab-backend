import { describe, expect, it } from "vitest";
import { Persister } from "../../src/server/store.js";
import { sleep } from "../helpers.js";

const opts = { batchMax: 4, batchBytes: 1 << 20, queueMax: 1000, queueBytes: 1 << 20 };
const u = (n: number) => new Uint8Array([n]);

describe("Persister (group commit)", () => {
  it("one batch in flight; what arrives meanwhile forms the next batch; callbacks in order", async () => {
    const batches: number[][] = [];
    let release!: () => void;
    const p = new Persister(async (_d, ups) => { batches.push(ups.map((x) => x[0])); await new Promise<void>((r) => (release = r)); }, opts);
    const done: number[] = [];
    for (let i = 0; i < 7; i++) p.enqueue("d", u(i), () => done.push(i));
    await sleep(10);
    expect(batches).toEqual([[0]]); // first update went out alone; nothing acked yet
    expect(done).toEqual([]);
    release(); await sleep(10);
    expect(batches[1]).toEqual([1, 2, 3, 4]); // batchMax 4
    expect(done).toEqual([0]);
    release(); await sleep(10); release(); await sleep(10);
    expect(done).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(await p.drain(100)).toBe(true);
  });

  it("a failing append is retried with the same batch and nothing is acked meanwhile", async () => {
    let calls = 0;
    const errors: string[] = [];
    const seen: number[][] = [];
    const p = new Persister(async (_d, ups) => { seen.push(ups.map((x) => x[0])); if (++calls < 3) throw new Error("down"); }, opts, { onError: (e) => errors.push(e.message) });
    const done: number[] = [];
    p.enqueue("d", u(1), () => done.push(1));
    p.enqueue("d", u(2), () => done.push(2));
    await sleep(50);
    expect(done).toEqual([]);
    await p.drain(3000);
    expect(errors).toEqual(["down", "down"]);
    expect(done).toEqual([1, 2]);
    expect(seen.at(-1)).toEqual(seen.at(-2)); // same prefix retried, not reordered or dropped
  });

  it("reports backpressure above the queue limit and releases it below half", async () => {
    const events: boolean[] = [];
    let release!: () => void;
    const p = new Persister(async () => { await new Promise<void>((r) => (release = r)); }, { ...opts, queueMax: 5, batchMax: 100 }, { onPressure: (h) => events.push(h) });
    for (let i = 0; i < 8; i++) p.enqueue("d", u(i));
    await sleep(5);
    expect(events).toEqual([true]);
    release(); await sleep(5); release(); await sleep(5);
    expect(events).toEqual([true, false]);
  });
});
