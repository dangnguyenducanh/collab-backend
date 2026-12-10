import { monitorEventLoopDelay } from "node:perf_hooks";
import client from "prom-client";

// One Registry per gateway instance (not the global one) so several gateways can
// live in one test process. Labels are low-cardinality on purpose: no per-document labels.
export function createMetrics() {
  const registry = new client.Registry();
  client.collectDefaultMetrics({ register: registry });
  const reg = [registry];
  const fine = [0.0005, 0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1];

  const m = {
    registry,
    connections: new client.Gauge({ name: "collab_connections", help: "open websockets", labelNames: ["role"], registers: reg }),
    rooms: new client.Gauge({ name: "collab_rooms", help: "open rooms", registers: reg }),
    wsCloses: new client.Counter({ name: "collab_ws_closes_total", help: "socket closes by code", labelNames: ["code"], registers: reg }),
    messages: new client.Counter({ name: "collab_messages_total", help: "frames", labelNames: ["dir", "type"], registers: reg }),
    bytes: new client.Counter({ name: "collab_bytes_total", help: "bytes", labelNames: ["dir"], registers: reg }),
    syncLatency: new client.Histogram({
      name: "collab_sync_latency_seconds", help: "edit received at origin gateway -> written to a recipient socket",
      labelNames: ["path"], buckets: fine, registers: reg,
    }),
    ackSeconds: new client.Histogram({
      name: "collab_ack_seconds", help: "EDIT received -> ACK written", buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5], registers: reg,
    }),
    persistBatchSeconds: new client.Histogram({
      name: "collab_persist_batch_seconds", help: "append_updates round trip", buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5], registers: reg,
    }),
    persistBatchSize: new client.Histogram({
      name: "collab_persist_batch_size", help: "updates per group-commit batch", buckets: [1, 2, 4, 8, 16, 32, 64, 128, 256], registers: reg,
    }),
    persistQueueDepth: new client.Gauge({ name: "collab_persist_queue_depth", help: "updates waiting to be committed", registers: reg }),
    persistErrors: new client.Counter({ name: "collab_persist_errors_total", help: "failed append attempts", registers: reg }),
    updatesPersisted: new client.Counter({ name: "collab_updates_persisted_total", help: "update rows committed", registers: reg }),
    compactions: new client.Counter({ name: "collab_compactions_total", help: "compactions", labelNames: ["result"], registers: reg }),
    redisPublishErrors: new client.Counter({ name: "collab_redis_publish_errors_total", help: "publishes that failed", registers: reg }),
    redisState: new client.Gauge({ name: "collab_redis_state", help: "1 = subscriber connected", registers: reg }),
    catchups: new client.Counter({ name: "collab_catchups_total", help: "Postgres catch-ups after a Redis reconnect", registers: reg }),
    loopLag: new client.Histogram({
      name: "collab_event_loop_lag_seconds", help: "event loop delay sampled every second", buckets: [0.001, 0.0025, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1], registers: reg,
    }),
  };

  const h = monitorEventLoopDelay({ resolution: 10 });
  h.enable();
  const timer = setInterval(() => {
    // Max over the last second: the stall a client would feel. The timer behind the histogram fires every
    // `resolution` ms, so an idle loop reads 10 ms (measured); subtract it so that idle = 0.
    m.loopLag.observe(Math.max(0, h.max / 1e9 - 0.010));
    h.reset();
  }, 1000);
  timer.unref();
  return { ...m, stop: () => { clearInterval(timer); h.disable(); registry.clear(); } };
}
export type Metrics = ReturnType<typeof createMetrics>;
