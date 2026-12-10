import { Writable } from "node:stream";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Gateway } from "../../src/server/gateway.js";
import { Tracing } from "../../src/server/tracing.js";
import { client, newDoc, startGw, token, waitFor } from "../helpers.js";

// SPEC section 8 / acceptance C1-C3.

// Every metric name of SPEC section 8 plus the default process metrics that the dashboard uses.
const SECTION_8 = [
  "collab_connections", "collab_rooms", "collab_ws_closes_total", "collab_messages_total", "collab_bytes_total",
  "collab_sync_latency_seconds", "collab_ack_seconds", "collab_persist_batch_seconds", "collab_persist_batch_size",
  "collab_persist_queue_depth", "collab_persist_errors_total", "collab_updates_persisted_total", "collab_compactions_total",
  "collab_redis_publish_errors_total", "collab_redis_state", "collab_catchups_total", "collab_event_loop_lag_seconds",
  "process_cpu_seconds_total", "process_resident_memory_bytes", "nodejs_heap_size_used_bytes", "nodejs_gc_duration_seconds",
];

describe("C1 metrics", () => {
  let gw: Gateway;
  beforeAll(async () => { gw = await startGw(); });
  afterAll(async () => { await gw.stop(); });

  it("every metric of section 8 is exposed on /metrics, and moves when a client edits", async () => {
    const docId = await newDoc(gw);
    const c = client(gw, docId, "m1"), d = client(gw, docId, "m2");
    await waitFor(() => c.provider.synced && d.provider.synced, 5000, "synced");
    c.text.insert(0, "metrics");
    await waitFor(() => d.text.toString() === "metrics" && c.provider.pending.size === 0, 5000, "edit acked");
    c.provider.destroy(); d.provider.destroy();
    await waitFor(async () => /collab_ws_closes_total\{code="1000"\} [1-9]/.test(await (await fetch(`http://127.0.0.1:${gw.port}/metrics`)).text()), 3000, "close counted");

    const body = await (await fetch(`http://127.0.0.1:${gw.port}/metrics`)).text();
    const missing = SECTION_8.filter((n) => !new RegExp(`^# TYPE ${n} `, "m").test(body));
    expect(missing).toEqual([]);
    // The values that the dashboard plots are non-trivial after one edit.
    expect(body).toMatch(/collab_sync_latency_seconds_count\{path="local"\} [1-9]/);
    expect(body).toMatch(/collab_ack_seconds_count [1-9]/);
    expect(body).toMatch(/collab_updates_persisted_total [1-9]/);
    expect(body).toMatch(/collab_messages_total\{dir="in",type="edit"\} [1-9]/);
  });
});

describe("C3 structured logs", () => {
  it("are JSON lines with the documented fields, and never contain a token", async () => {
    const lines: string[] = [];
    const sink = new Writable({ write(chunk, _enc, cb) { lines.push(...String(chunk).split("\n").filter(Boolean)); cb(); } });
    const gw = await startGw({ logLevel: "info" }, sink);
    let stopped = false;
    try {
      const docId = await newDoc(gw);
      const tok = await token("log-user");
      // Token once in the header (the provider's way) and once in the query string (the browser's way).
      const c = client(gw, docId, "log-user");
      const WebSocket = (await import("ws")).default;
      const ws = new WebSocket(`ws://127.0.0.1:${gw.port}/ws/${docId}?token=${tok}`);
      await waitFor(() => ws.readyState === 1 && c.provider.synced, 5000, "both connected");
      c.text.insert(0, "secret document content 12345");
      await waitFor(() => c.provider.pending.size === 0, 5000, "acked");
      ws.close(); c.provider.destroy();
      // A bad token is logged by reason, not by value.
      const bad = new WebSocket(`ws://127.0.0.1:${gw.port}/ws/${docId}?token=${tok}x`);
      bad.on("error", () => {});
      await waitFor(() => lines.some((l) => l.includes("auth_failed")), 3000, "auth_failed line");
      await waitFor(() => lines.filter((l) => l.includes("conn_close")).length >= 2, 3000, "conn_close lines");
      await gw.stop(); stopped = true;
      const records = lines.map((l) => JSON.parse(l) as Record<string, unknown>); // throws if any line is not JSON
      for (const r of records) {
        expect(typeof r.time).toBe("string");
        expect(typeof r.level).toBe("number");
        expect(r.gw).toBe(gw.cfg.gatewayId);
        expect(typeof r.msg).toBe("string");
      }
      const byMsg = (m: string) => records.filter((r) => r.msg === m);
      expect(byMsg("conn_open")[0]).toMatchObject({ doc: docId, user: "log-user" });
      expect(typeof byMsg("conn_open")[0].conn).toBe("string");
      expect(byMsg("conn_close")[0]).toMatchObject({ doc: docId, user: "log-user" });
      expect(typeof byMsg("conn_close")[0].code).toBe("number");
      expect(byMsg("room_open")[0].doc).toBe(docId);
      expect(byMsg("auth_failed")[0].reason).toBeTruthy();
      const all = lines.join("\n");
      expect(all).not.toContain(tok);
      expect(all).not.toContain(tok.split(".")[1]); // not even the payload part
      expect(all).not.toContain("secret document content");
    } finally { if (!stopped) await gw.stop().catch(() => {}); }
  });
});

describe("C2 one edit, one trace across two gateways", () => {
  it("client.edit -> gateway.edit -> persist.wait / redis.publish -> gateway.redis_receive -> gateway.fanout -> client.apply", async () => {
    const exporter = new InMemorySpanExporter();
    const tr = (id: string) => new Tracing("collab-test", id, { exporter });
    const gx = await startGw({}, undefined, tr("x")); // gateways get their own Tracing, sharing one in-memory exporter
    const gy = await startGw({}, undefined, tr("y"));
    const clientTracing = tr("client");
    try {
      const docId = await newDoc(gx);
      const a = client(gx, docId, "ta"), b = client(gy, docId, "tb");
      await waitFor(() => a.provider.synced && b.provider.synced, 5000, "synced");
      exporter.reset();

      // An ordinary edit creates no span at all: the hot path is untraced.
      a.text.insert(0, "plain");
      await waitFor(() => b.text.toString() === "plain" && a.provider.pending.size === 0, 5000, "plain edit");
      expect(exporter.getFinishedSpans()).toHaveLength(0);

      const root = clientTracing.root("client.edit")!;
      let update!: Uint8Array;
      a.doc.once("update", (u: Uint8Array) => { update = u; });
      a.doc.transact(() => a.text.insert(0, "traced "), a.provider);
      const got = new Promise<string>((resolve) => b.provider.on("traced", resolve));
      a.provider.sendTracedEdit(update, root.traceparent);
      const tp = await got;
      clientTracing.start("client.apply", tp)!.end();
      await waitFor(() => a.provider.pending.size === 0, 5000, "traced edit acked");
      root.end();
      await waitFor(() => exporter.getFinishedSpans().length >= 7, 3000, "7 spans");

      const spans = exporter.getFinishedSpans();
      const byName = new Map(spans.map((s) => [s.name, s]));
      expect([...byName.keys()].sort()).toEqual(
        ["client.apply", "client.edit", "gateway.edit", "gateway.fanout", "gateway.redis_receive", "persist.wait", "redis.publish"]);
      expect(new Set(spans.map((s) => s.spanContext().traceId)).size).toBe(1);
      const parentOf = (n: string) => spans.find((s) => s.spanContext().spanId === byName.get(n)!.parentSpanContext?.spanId)?.name;
      expect(parentOf("gateway.edit")).toBe("client.edit");
      expect(parentOf("persist.wait")).toBe("gateway.edit");
      expect(parentOf("redis.publish")).toBe("gateway.edit");
      expect(parentOf("gateway.redis_receive")).toBe("redis.publish");
      expect(parentOf("gateway.fanout")).toBe("gateway.redis_receive"); // the fanout on gateway Y
      expect(parentOf("client.apply")).toBe("gateway.fanout");
      // Two different gateways took part. (gateway.fanout on X exists only if X had other local clients: it had none.)
      const gateways = new Set(spans.map((s) => s.attributes["gateway.id"]).filter(Boolean));
      expect(gateways).toEqual(new Set([gx.cfg.gatewayId, gy.cfg.gatewayId]));
      expect(byName.get("persist.wait")!.attributes["batch.size"]).toBeGreaterThanOrEqual(1);
      // The traced text arrived intact (the trace does not change what is synced).
      await waitFor(() => b.text.toString() === "traced plain", 3000, "text");
      a.provider.destroy(); b.provider.destroy();
    } finally {
      await Promise.all([gx.stop(), gy.stop(), clientTracing.shutdown()]);
    }
  });
});
