import os from "node:os";

const int = (v: string | undefined, d: number) => (v === undefined || v === "" ? d : Number(v));

export interface Config {
  port: number;
  gatewayId: string;
  databaseUrl: string;
  redisUrl: string;
  jwtSecret: string;
  authDevLogin: boolean;
  roomIdleMs: number;
  compactEvery: number;
  persistBatchMax: number;
  persistBatchBytes: number;
  persistQueueMax: number;
  persistQueueBytes: number;
  pgQueryTimeoutMs: number;
  pgPoolMax: number;
  batchMs: number; // O1 (step 3); 0 = off
  wsCompression: boolean; // O2 (step 3)
  webDir: string;
  logLevel: string;
  wsBufferSoft: number;
  wsBufferHard: number;
  rateLimitPerSec: number;
  rateLimitBurst: number;
  catchupRecheckMs: number;
  pingIntervalMs: number;
  otlpEndpoint: string; // empty = tracing off
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const jwtSecret = env.JWT_SECRET ?? "";
  if (jwtSecret.length < 16) throw new Error("JWT_SECRET must be set (at least 16 characters)");
  return {
    port: int(env.PORT, 8080),
    gatewayId: env.GATEWAY_ID || os.hostname(),
    databaseUrl: env.DATABASE_URL ?? "postgres://collab:collab@127.0.0.1:18742/collab",
    redisUrl: env.REDIS_URL ?? "redis://127.0.0.1:18743",
    jwtSecret,
    authDevLogin: env.AUTH_DEV_LOGIN === "1",
    roomIdleMs: int(env.ROOM_IDLE_MS, 30_000),
    compactEvery: int(env.COMPACT_EVERY, 500),
    persistBatchMax: int(env.PERSIST_BATCH_MAX, 256),
    persistBatchBytes: 2 << 20,
    persistQueueMax: int(env.PERSIST_QUEUE_MAX, 20_000),
    persistQueueBytes: 64 << 20,
    pgQueryTimeoutMs: int(env.PG_QUERY_TIMEOUT_MS, 5000),
    pgPoolMax: int(env.PG_POOL_MAX, 3),
    batchMs: int(env.BATCH_MS, 0),
    wsCompression: env.WS_COMPRESSION === "1",
    webDir: env.WEB_DIR ?? "web/dist",
    logLevel: env.LOG_LEVEL ?? "info",
    wsBufferSoft: 256 << 10,
    wsBufferHard: 4 << 20,
    rateLimitPerSec: int(env.RATE_LIMIT_PER_SEC, 200),
    rateLimitBurst: int(env.RATE_LIMIT_BURST, 400),
    catchupRecheckMs: int(env.CATCHUP_RECHECK_MS, 2000),
    pingIntervalMs: int(env.PING_INTERVAL_MS, 20_000),
    otlpEndpoint: env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "",
  };
}
