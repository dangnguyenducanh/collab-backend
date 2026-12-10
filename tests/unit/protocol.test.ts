import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import * as P from "../../src/protocol.js";

describe("protocol round trips", () => {
  it("EDIT", () => {
    const u = new Uint8Array([1, 2, 3, 250]);
    const d = P.decoder(P.encodeEdit(300, "00-abc-def-01", u));
    expect(P.readType(d)).toBe(P.MSG_EDIT);
    const e = P.readEdit(d);
    expect(e.seq).toBe(300);
    expect(e.traceparent).toBe("00-abc-def-01");
    expect([...e.update]).toEqual([...u]);
  });
  it("ACK, HELLO, SYNC, UPDATE_T", () => {
    let d = P.decoder(P.encodeAck(70000));
    expect(P.readType(d)).toBe(P.MSG_ACK);
    expect(P.readUint(d)).toBe(70000);

    d = P.decoder(P.encodeHello("gw-é", P.ROLE_VIEWER, 1_700_000_000_123));
    expect(P.readType(d)).toBe(P.MSG_HELLO);
    expect(P.readHello(d)).toEqual({ gatewayId: "gw-é", role: 0, serverTimeMs: 1_700_000_000_123 });

    d = P.decoder(P.encodeSyncUpdate(new Uint8Array([9, 9])));
    expect(P.readType(d)).toBe(P.MSG_SYNC);
    expect(P.readUint(d)).toBe(P.SYNC_UPDATE);
    expect([...P.readBytes(d)]).toEqual([9, 9]);

    d = P.decoder(P.encodeUpdateT("tp", new Uint8Array([7])));
    expect(P.readType(d)).toBe(P.MSG_UPDATE_T);
    expect(P.readString(d)).toBe("tp");
    expect([...P.readBytes(d)]).toEqual([7]);
  });
  it("sync step1 carries a real state vector", () => {
    const doc = new Y.Doc();
    doc.getText("t").insert(0, "hi");
    const d = P.decoder(P.encodeSyncStep1(Y.encodeStateVector(doc)));
    P.readType(d); P.readUint(d);
    expect(Y.decodeStateVector(P.readBytes(d)).get(doc.clientID)).toBe(2);
  });
  it("Redis envelope keeps a float64 timestamp", () => {
    const env: P.Envelope = { kind: P.ENV_UPDATE, origin: "gw1", tRecvMs: 1700000000123.456, traceparent: "", payload: new Uint8Array([5, 6]) };
    const back = P.decodeEnvelope(P.encodeEnvelope(env));
    expect(back.tRecvMs).toBe(env.tRecvMs);
    expect(back.origin).toBe("gw1");
    expect([...back.payload]).toEqual([5, 6]);
  });
});
