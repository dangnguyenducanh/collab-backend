import { randomUUID } from "node:crypto";
import http from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type WebSocket } from "ws";
import { CLOSE, encodeHello, ROLE_EDITOR, ROLE_VIEWER } from "../protocol.js";
import { verifyToken, type Principal } from "./auth.js";
import { Bus } from "./bus.js";
import { loadConfig, type Config } from "./config.js";
import { Conn } from "./conn.js";
import { makeHttpHandler } from "./http.js";
import { makeLogger, type Logger } from "./log.js";
import { createMetrics, type Metrics } from "./metrics.js";
import { Room } from "./room.js";
import { mergeRowsPerDoc, Persister, Store } from "./store.js";
import { Tracing } from "./tracing.js";

const WS_PATH = /^\/ws\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

/** HTTP + WebSocket server. Holds only caches of what Postgres knows (rooms), so any gateway can serve any document. */
export class Gateway {
  readonly rooms = new Map<string, Room>();
  readonly conns = new Set<Conn>();
  readonly log: Logger;
  readonly metrics: Metrics;
  readonly store: Store;
  readonly bus: Bus;
  readonly persister: Persister;
  readonly tracing: Tracing;
  private server: http.Server;
  private wss: WebSocketServer;
  private pingTimer?: NodeJS.Timeout;
  private stopping = false;
  private paused = false;
  private compactChain: Promise<void> = Promise.resolve();
  private compactPending = new Set<string>();

  private constructor(readonly cfg: Config, logDest?: NodeJS.WritableStream, tracing?: Tracing) {
    this.log = makeLogger(cfg.gatewayId, cfg.logLevel, logDest);
    this.metrics = createMetrics();
    this.tracing = tracing ?? new Tracing("collab-gateway", cfg.gatewayId, { url: cfg.otlpEndpoint || undefined });
    this.store = new Store(cfg.databaseUrl, { max: cfg.pgPoolMax, queryTimeoutMs: cfg.pgQueryTimeoutMs }, this.log);
    this.bus = new Bus(cfg.redisUrl, this.log);
    this.bus.onState = (up) => this.metrics.redisState.set(up ? 1 : 0);
    this.bus.onPublishError = () => this.metrics.redisPublishErrors.inc();
    // After Redis comes back, messages published meanwhile are gone: every open room re-reads Postgres.
    // A second read a little later covers updates that were published into the gap (lost) but committed only
    // after the first read; their commit latency is far below this delay unless Postgres is stalled.
    this.bus.onReconnect(() => {
      for (const r of this.rooms.values()) {
        void r.catchUp();
        setTimeout(() => void r.catchUp(), cfg.catchupRecheckMs).unref();
      }
    });
    // ... and rooms whose publishes failed during the outage tell their peers to do the same.
    this.bus.onPublisherReady(() => { for (const r of this.rooms.values()) void r.resyncPeers(); });

    this.persister = new Persister(
      (docs, updates) => {
        if (cfg.batchMs > 0) ({ docs, updates } = mergeRowsPerDoc(docs, updates)); // O1
        return this.store.appendBatch(docs, updates, cfg.gatewayId);
      },
      { batchMax: cfg.persistBatchMax, batchBytes: cfg.persistBatchBytes, queueMax: cfg.persistQueueMax, queueBytes: cfg.persistQueueBytes },
      {
        onBatch: (n, s) => { this.metrics.persistBatchSize.observe(n); this.metrics.persistBatchSeconds.observe(s); this.metrics.updatesPersisted.inc(n); },
        onError: (e) => { this.metrics.persistErrors.inc(); this.log.warn({ msg: "persist_error", reason: e.message }); },
        onDepth: (n) => this.metrics.persistQueueDepth.set(n),
        onPressure: (high) => this.setPaused(high),
      },
    );

    this.server = http.createServer(makeHttpHandler(this));
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: 1 << 20,
      perMessageDeflate: cfg.wsCompression ? { threshold: 128, zlibDeflateOptions: { level: 1 }, concurrencyLimit: 4 } : false,
    });
    this.server.on("upgrade", (req, socket, head) => void this.onUpgrade(req, socket, head));
  }

  static async start(partial: Partial<Config> & { jwtSecret: string }, logDest?: NodeJS.WritableStream, tracing?: Tracing): Promise<Gateway> {
    const cfg = { ...loadConfig({ JWT_SECRET: partial.jwtSecret } as NodeJS.ProcessEnv), ...partial };
    const gw = new Gateway(cfg, logDest, tracing);
    await new Promise<void>((resolve, reject) => {
      gw.server.once("error", reject);
      gw.server.listen(cfg.port, "0.0.0.0", () => resolve());
    });
    await gw.bus.waitReady(3000);
    gw.pingTimer = setInterval(() => gw.pingAll(), cfg.pingIntervalMs);
    gw.pingTimer.unref();
    gw.log.info({ msg: "listening", port: gw.port });
    return gw;
  }

  get port(): number { return (this.server.address() as { port: number }).port; }
  get isStopping() { return this.stopping; }

  // ---- upgrade --------------------------------------------------------------
  private reject(socket: Duplex, status: number, text: string) {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  }

  private async onUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer) {
    socket.on("error", () => {});
    try {
      if (this.stopping) return this.reject(socket, 503, "Service Unavailable");
      // Only the path is used from here on: the query string may hold the token and is never logged.
      const url = new URL(req.url ?? "/", "http://x");
      const m = WS_PATH.exec(url.pathname);
      if (!m) return this.reject(socket, 404, "Not Found");
      const docId = m[1].toLowerCase();
      const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
      const token = bearer ?? url.searchParams.get("token");
      let who: Principal;
      try {
        if (!token) throw new Error("no token");
        who = await verifyToken(this.cfg.jwtSecret, token);
      } catch (e) {
        this.log.info({ msg: "auth_failed", doc: docId, reason: (e as Error).message.slice(0, 80) });
        return this.reject(socket, 401, "Unauthorized");
      }
      let access;
      try { access = await this.store.access(docId, who.sub); } catch (e) {
        this.log.warn({ msg: "access_check_failed", doc: docId, reason: (e as Error).message });
        return this.reject(socket, 503, "Service Unavailable");
      }
      if (access === "missing") return this.reject(socket, 404, "Not Found");
      if (access === "forbidden") return this.reject(socket, 403, "Forbidden");
      this.wss.handleUpgrade(req, socket, head, (ws) => this.onConnect(ws, docId, who, access === "editor" ? ROLE_EDITOR : ROLE_VIEWER));
    } catch (e) {
      this.log.error({ msg: "upgrade_error", reason: (e as Error).message });
      socket.destroy();
    }
  }

  private onConnect(ws: WebSocket, docId: string, who: Principal, role: number) {
    const roleLabel = role === ROLE_EDITOR ? "editor" : "viewer";
    const conn = new Conn(
      randomUUID(), ws, who.sub, who.name, role,
      { bufferSoft: this.cfg.wsBufferSoft, bufferHard: this.cfg.wsBufferHard, ratePerSec: this.cfg.rateLimitPerSec, burst: this.cfg.rateLimitBurst },
      (n) => this.metrics.bytes.inc({ dir: "out" }, n),
    );
    this.conns.add(conn);
    this.metrics.connections.inc({ role: roleLabel });
    this.log.info({ msg: "conn_open", doc: docId, conn: conn.id, user: who.sub, role: roleLabel, ext: ws.extensions || undefined });

    ws.on("pong", () => { conn.alive = true; });
    ws.on("error", () => {});
    ws.on("close", (code) => {
      conn.closed = true;
      clearTimeout(conn.expTimer);
      this.conns.delete(conn);
      this.metrics.connections.dec({ role: roleLabel });
      this.metrics.wsCloses.inc({ code: String(code) });
      conn.room?.leave(conn);
      this.log.info({ msg: "conn_close", doc: docId, conn: conn.id, user: who.sub, code });
    });
    ws.on("message", (data, isBinary) => {
      if (!isBinary) return conn.close(CLOSE.UNSUPPORTED, "binary only");
      if (!conn.allow()) return conn.close(CLOSE.RATE_LIMIT, "rate limit");
      const bytes = data as Buffer;
      this.metrics.bytes.inc({ dir: "in" }, bytes.length);
      conn.room?.onMessage(conn, bytes);
    });

    // Token expiry: close with 4401 at `exp`; the client fetches a new token and reconnects.
    const ms = Math.min(who.exp * 1000 - Date.now(), 2 ** 31 - 1);
    conn.expTimer = setTimeout(() => conn.close(CLOSE.UNAUTHORIZED, "token expired"), Math.max(ms, 0));

    conn.send(encodeHello(this.cfg.gatewayId, role, Date.now()));
    if (this.paused) ws.pause();
    this.getRoom(docId).join(conn);
  }

  // ---- rooms ----------------------------------------------------------------
  private getRoom(docId: string): Room {
    let r = this.rooms.get(docId);
    if (!r) {
      r = new Room(docId, {
        cfg: this.cfg, bus: this.bus, store: this.store, persister: this.persister, metrics: this.metrics, log: this.log, tracing: this.tracing,
        scheduleCompaction: (d) => this.scheduleCompaction(d),
        compactNow: (d) => this.compactNow(d),
        removeRoom: (room) => { if (this.rooms.get(room.docId) === room) this.rooms.delete(room.docId); this.metrics.rooms.set(this.rooms.size); },
        loadFailed: (room, err) => {
          // Postgres unavailable while loading: drop the room, tell the clients to retry later (1013).
          this.log.warn({ msg: "room_load_failed", doc: room.docId, reason: err.message });
          if (this.rooms.get(room.docId) === room) this.rooms.delete(room.docId);
          this.metrics.rooms.set(this.rooms.size);
          for (const c of [...room.conns]) c.close(CLOSE.TRY_AGAIN, "storage unavailable");
          room.destroyNow();
        },
      });
      this.rooms.set(docId, r);
      this.metrics.rooms.set(this.rooms.size);
    }
    return r;
  }

  // ---- compaction: one at a time per gateway --------------------------------------
  private scheduleCompaction(docId: string): boolean {
    if (this.stopping || this.compactPending.has(docId)) return false;
    void this.compactNow(docId);
    return true;
  }

  private compactNow(docId: string): Promise<void> {
    if (this.compactPending.has(docId)) return this.compactChain;
    this.compactPending.add(docId);
    this.compactChain = this.compactChain.then(async () => {
      this.compactPending.delete(docId);
      if (this.stopping) return;
      const t0 = performance.now();
      try {
        const r = await this.store.compact(docId);
        this.metrics.compactions.inc({ result: r.result });
        if (r.result !== "noop") this.log.info({ msg: "compaction", doc: docId, result: r.result, rows: r.rows, ms: Math.round(performance.now() - t0) });
      } catch (e) {
        this.metrics.compactions.inc({ result: "error" });
        this.log.warn({ msg: "compaction", doc: docId, result: "error", reason: (e as Error).message });
      }
      this.rooms.get(docId)?.recheckCompaction();
    });
    return this.compactChain;
  }

  // ---- misc -------------------------------------------------------------------
  private setPaused(high: boolean) {
    this.paused = high;
    for (const c of this.conns) { if (high) c.ws.pause(); else c.ws.resume(); }
    this.log.warn({ msg: "backpressure", paused: high });
  }

  private pingAll() {
    for (const c of this.conns) {
      if (!c.alive) { c.ws.terminate(); continue; } // no pong since the last ping: half-open
      c.alive = false;
      try { c.ws.ping(); } catch { /* closing */ }
    }
  }

  /** SIGTERM path: stop accepting, flush the persist queue, close sockets with 1001 (clients reconnect elsewhere). */
  async stop() {
    this.stopping = true;
    clearInterval(this.pingTimer);
    this.server.close();
    const flushed = await this.persister.drain(10_000);
    if (!flushed) this.log.warn({ msg: "shutdown_unflushed", depth: this.persister.depth });
    for (const c of this.conns) c.close(CLOSE.GOING_AWAY, "shutdown");
    await this.compactChain;
    await this.finish();
  }

  /** Crash simulation for tests: sockets are cut, nothing is flushed, no compaction. */
  async kill() {
    this.stopping = true;
    this.persister.stop();
    for (const c of this.conns) c.ws.terminate();
    await this.finish();
  }

  private async finish() {
    clearInterval(this.pingTimer);
    for (const r of this.rooms.values()) r.destroyNow();
    this.rooms.clear();
    this.wss.close();
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
    await this.bus.close();
    await this.store.close().catch(() => {});
    await this.tracing.shutdown().catch(() => {});
    this.metrics.stop();
  }
}

