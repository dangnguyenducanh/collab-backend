import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { findMissing, mergedState, parseAcks } from "../../scripts/verify.js";

function writer(clientID: number) {
  const doc = new Y.Doc(); doc.clientID = clientID;
  const log: Uint8Array[] = [];
  doc.on("update", (u: Uint8Array) => log.push(u));
  return { doc, log, text: doc.getText("t") };
}

describe("verifier", () => {
  it("negative control: dropping one logged update reports exactly that one acked item", () => {
    const w = writer(777);
    const acked: Array<{ doc: string; client: number; clock: number; len: number }> = [];
    let clock = 0;
    for (const s of ["aaa", "bb", "cccc"]) { w.text.insert(w.text.length, s); acked.push({ doc: "d", client: 777, clock, len: s.length }); clock += s.length; }
    expect(findMissing(mergedState(null, w.log), acked)).toEqual([]);
    const damaged = w.log.slice(0, 2); // the last update is gone from the log
    expect(findMissing(mergedState(null, damaged), acked)).toEqual([acked[2]]);
  });

  it("a hole in the middle also fails every later item (prefix semantics)", () => {
    const w = writer(5);
    const acked = [];
    let clock = 0;
    for (const s of ["a", "b", "c"]) { w.text.insert(w.text.length, s); acked.push({ doc: "d", client: 5, clock, len: 1 }); clock += 1; }
    const missing = findMissing(mergedState(null, [w.log[0], w.log[2]]), acked);
    expect(missing.length).toBeGreaterThanOrEqual(1);
    expect(missing).toContainEqual(acked[1]);
  });

  it("checks deletions against the delete set", () => {
    const w = writer(9);
    w.text.insert(0, "hello");
    w.text.delete(1, 2);
    const ins = w.log[0]; const del = w.log[1];
    const items = [{ doc: "d", client: 9, clock: 1, len: 2, del: true }];
    expect(findMissing(mergedState(null, [ins, del]), items)).toEqual([]);
    expect(findMissing(mergedState(null, [ins]), items)).toEqual(items);
  });

  it("parses harness JSONL and k6 log lines", () => {
    const text = [
      '{"doc":"d1","client":5,"clock":0,"len":3}',
      'time="2026-12-10T10:00:00Z" level=info msg="ACKED {\\"c\\":12,\\"d\\":\\"d2\\",\\"n\\":40}" source=console',
      "garbage",
    ].join("\n");
    expect(parseAcks(text)).toEqual([
      { doc: "d1", client: 5, clock: 0, len: 3, del: false },
      { doc: "d2", client: 12, clock: 0, len: 40 },
    ]);
  });
});
