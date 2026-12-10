import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { Gateway } from "../../src/server/gateway.js";
import { client, newDoc, startGw, token, waitFor } from "../helpers.js";

// O2 (WS_COMPRESSION=1): permessage-deflate is negotiated only if the gateway offers it AND the client asks for it,
// so the experiment is meaningless unless both halves are checked.
describe("IT11 O2 permessage-deflate", () => {
  let on: Gateway, off: Gateway;
  beforeAll(async () => { on = await startGw({ wsCompression: true }); off = await startGw({ wsCompression: false }); });
  afterAll(async () => { await on.stop(); await off.stop(); });

  const extensions = (gw: Gateway, docId: string) => new Promise<string>((resolve, reject) => {
    token("ext").then((t) => {
      const ws = new WebSocket(`ws://127.0.0.1:${gw.port}/ws/${docId}`, { headers: { authorization: `Bearer ${t}` }, perMessageDeflate: true });
      ws.on("open", () => { resolve(ws.extensions); ws.close(); });
      ws.on("error", reject);
    }, reject);
  });

  it("is negotiated with the flag and not without it", async () => {
    const docId = await newDoc(on);
    expect(await extensions(on, docId)).toContain("permessage-deflate");
    expect(await extensions(off, docId)).toBe("");
  });

  it("clients still converge when messages are compressed (a 4 KiB insert is above the 128-byte threshold)", async () => {
    const docId = await newDoc(on);
    const a = client(on, docId, "ca"), b = client(on, docId, "cb");
    await waitFor(() => a.provider.synced && b.provider.synced, 5000, "synced");
    a.text.insert(0, "x".repeat(4096));
    b.text.insert(0, "y".repeat(64));
    for (const c of [a, b]) expect(await c.provider.whenIdle(5000)).toBe(true);
    await waitFor(() => a.text.toString() === b.text.toString() && a.text.length === 4096 + 64, 5000, "texts equal");
    expect(await on.store.text(docId)).toBe(a.text.toString());
    a.provider.destroy(); b.provider.destroy();
  });
});
