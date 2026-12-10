import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { rng, randomEdit } from "../helpers.js";

// Compaction relies on Y.mergeUpdates being usable without a Y.Doc, including when the log has
// "holes" that fill in later (an update whose dependency is committed in a later row).
describe("Y.mergeUpdates as the compaction primitive", () => {
  function history(seed: number) {
    const r = rng(seed);
    const docs = [new Y.Doc(), new Y.Doc(), new Y.Doc()];
    const updates: Uint8Array[] = [];
    docs.forEach((d) => d.on("update", (u: Uint8Array, o: unknown) => { if (o !== "sync") updates.push(u); }));
    for (let i = 0; i < 120; i++) {
      const d = docs[Math.floor(r() * 3)];
      randomEdit(d.getText("t"), r, "x");
      if (r() < 0.2) { // occasional partial sync between two replicas
        const [a, b] = [docs[Math.floor(r() * 3)], docs[Math.floor(r() * 3)]];
        if (a !== b) Y.applyUpdate(b, Y.encodeStateAsUpdate(a), "sync");
      }
    }
    return { updates, r };
  }
  const textOf = (u: Uint8Array) => { const d = new Y.Doc(); Y.applyUpdate(d, u); return d.getText("t").toString(); };

  it("gives the same document for any order, any grouping, and merge-of-merges", () => {
    for (let seed = 1; seed <= 25; seed++) {
      const { updates, r } = history(seed);
      const expected = textOf(Y.mergeUpdates(updates));
      const shuffled = [...updates].sort(() => r() - 0.5);
      expect(textOf(Y.mergeUpdates(shuffled))).toBe(expected);
      // compaction in two stages with a hole: the snapshot only has the first half, later rows fill gaps
      const cut = Math.floor(r() * shuffled.length);
      const snapshot = Y.mergeUpdates(shuffled.slice(0, cut).length ? shuffled.slice(0, cut) : [Y.encodeStateAsUpdate(new Y.Doc())]);
      expect(textOf(Y.mergeUpdates([snapshot, ...shuffled.slice(cut)]))).toBe(expected);
      // and the state vector of a merge equals the one from applying to a doc
      const doc = new Y.Doc(); Y.applyUpdate(doc, Y.mergeUpdates(updates));
      expect(Y.decodeStateVector(Y.encodeStateVectorFromUpdate(Y.mergeUpdates(updates))))
        .toEqual(Y.decodeStateVector(Y.encodeStateVector(doc)));
    }
  });
});
