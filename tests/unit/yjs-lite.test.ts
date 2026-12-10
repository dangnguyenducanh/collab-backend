import { describe, expect, it } from "vitest";
import * as Y from "yjs";
// @ts-expect-error plain JS module shared with k6
import { decodeUpdateStrings, encText, tokensIn } from "../../loadtest/k6/yjs-lite.js";
import { rng } from "../helpers.js";

const CHARS = "0123456789:;";

/** Same inserts through real Yjs and through the hand-made encoder; returns both byte streams. */
function oneCase(r: () => number) {
  const client = 1 + Math.floor(r() * 0xfffffffe);
  const doc = new Y.Doc();
  doc.clientID = client;
  const real: Uint8Array[] = [];
  doc.on("update", (u: Uint8Array) => real.push(u));
  const text = doc.getText("t");
  const mine: Uint8Array[] = [];
  let clock = 0;
  const n = 1 + Math.floor(r() * 6);
  for (let i = 0; i < n; i++) {
    let s = "";
    const len = 1 + Math.floor(r() * 40);
    for (let k = 0; k < len; k++) s += CHARS[Math.floor(r() * CHARS.length)];
    text.insert(text.length, s);
    mine.push(encText(client, clock, s, i === 0 ? -1 : clock - 1, "t"));
    clock += s.length;
  }
  return { real, mine, doc };
}

describe("yjs-lite equals Yjs 13.6.33", () => {
  it("is byte-identical for 1,000 random cases and applies to a fresh doc", () => {
    const r = rng(42);
    for (let i = 0; i < 1000; i++) {
      const { real, mine, doc } = oneCase(r);
      expect(mine.length).toBe(real.length);
      mine.forEach((m, k) => expect(Buffer.from(m).equals(Buffer.from(real[k]))).toBe(true));
      const fresh = new Y.Doc();
      mine.forEach((m) => Y.applyUpdate(fresh, m));
      expect(fresh.getText("t").toString()).toBe(doc.getText("t").toString());
    }
  });

  it("decodes what Yjs produces: single, merged and server-style updates", () => {
    const r = rng(7);
    for (let i = 0; i < 300; i++) {
      const { real, doc } = oneCase(r);
      const strings = real.map((u) => decodeUpdateStrings(u).join(""));
      const merged = Y.mergeUpdates(real);
      expect(decodeUpdateStrings(merged).join("")).toBe(strings.join(""));
      // full state, as a joining client gets it
      expect(decodeUpdateStrings(Y.encodeStateAsUpdate(doc)).join("")).toBe(doc.getText("t").toString());
    }
  });

  it("decodes a second client's items (origin points into another client) and deletions", () => {
    const a = new Y.Doc(); const b = new Y.Doc();
    a.getText("t").insert(0, "1700000000000:1;");
    Y.applyUpdate(b, Y.encodeStateAsUpdate(a));
    const seen: Uint8Array[] = [];
    b.on("update", (u: Uint8Array) => seen.push(u));
    b.getText("t").insert(3, "1700000000001:2;");
    b.getText("t").delete(0, 2);
    const strings = seen.flatMap((u) => decodeUpdateStrings(u));
    expect(tokensIn(strings)).toEqual([[1700000000001, 2]]);
    // a full state with deleted content (ContentDeleted / GC structs) must also decode
    expect(() => decodeUpdateStrings(Y.encodeStateAsUpdate(b))).not.toThrow();
  });

  it("finds tokens in merged updates (batching keeps one sample per token)", () => {
    const u1 = encText(11, 0, "1700000000000:5;", -1, "t");
    const u2 = encText(11, 16, "1700000000010:5;", 15, "t");
    const tokens = tokensIn(decodeUpdateStrings(Y.mergeUpdates([u1, u2])));
    expect(tokens).toEqual([[1700000000000, 5], [1700000000010, 5]]);
  });

  it("throws on garbage instead of returning wrong samples", () => {
    expect(() => decodeUpdateStrings(new Uint8Array([1, 1, 1, 0, 31]))).toThrow();
  });
});
