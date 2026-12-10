import * as Y from "yjs";
import { describe, expect, it } from "vitest";
import { findMissing } from "../../scripts/verify.js";
import { itemsOf, lateUntil, pct, placementDiff, tokenTimes } from "../../scripts/failure/lib.js";

describe("failure harness helpers", () => {
  it("tokenTimes finds every token inserted by an update, also inside a merged one", () => {
    const d = new Y.Doc(); const ups: Uint8Array[] = [];
    d.on("update", (u: Uint8Array) => ups.push(u));
    const t = d.getText("t");
    t.insert(0, "1700000000001:3;"); t.insert(t.length, "1700000000002:3;"); t.delete(0, 2);
    expect(tokenTimes(ups[0])).toEqual([1700000000001]);
    expect(tokenTimes(Y.mergeUpdates(ups.slice(0, 2)))).toEqual([1700000000001, 1700000000002]);
    expect(tokenTimes(ups[2])).toEqual([]); // a pure delete inserts nothing
  });

  it("itemsOf feeds the verifier: an item that is in the state passes, one that is not is reported", () => {
    const d = new Y.Doc(); const ups: Uint8Array[] = [];
    d.on("update", (u: Uint8Array) => ups.push(u));
    d.getText("t").insert(0, "hello"); d.getText("t").delete(1, 2);
    const items = ups.flatMap((u) => itemsOf("doc", u));
    expect(items.some((i) => i.del)).toBe(true);
    const state = Y.mergeUpdates(ups);
    expect(findMissing(state, items)).toEqual([]);
    expect(findMissing(Y.mergeUpdates([ups[0]]), items).length).toBe(1); // without the delete update the delete is missing
    expect(findMissing(null, items).length).toBe(items.length);
  });

  it("pct, lateUntil and placementDiff", () => {
    expect(pct([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(pct([], 99)).toBeNaN();
    const s = [{ recv: 900, lag: 5000 }, { recv: 1000, lag: 5 }, { recv: 4000, lag: 1500 }, { recv: 9000, lag: 20 }];
    expect(lateUntil(s, 1000, 1000)).toBe(3000); // the 900 sample is before the fault and is ignored
    expect(lateUntil(s, 1000, 5000)).toBe(0);
    const before = { a: "g1", b: "g2", c: "g2", d: "g3" };
    expect(placementDiff(before, { a: "g1", b: "g1", c: "g3", d: "g3" }, "g2")).toEqual({ moved: 2, on_dead: 2, only_dead_moved: true, all_dead_moved: true });
    expect(placementDiff(before, { a: "g3", b: "g2", c: "g2", d: "g3" }, "g2").only_dead_moved).toBe(false);
  });
});
