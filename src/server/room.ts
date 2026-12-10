import * as Y from "yjs";
import {
  applyAwarenessUpdate, Awareness, encodeAwarenessUpdate, removeAwarenessStates,
} from "y-protocols/awareness";
import {
  channelFor, CLOSE, decodeEnvelope, decoder, encodeAwareness, encodeEnvelope, encodeSyncStep1, encodeSyncStep2,
  encodeSyncUpdate, encodeUpdateT, ENV_AWARENESS, ENV_PRESENCE_REQ, ENV_RESYNC, ENV_UPDATE, MAX_UPDATE_BYTES, MSG_AWARENESS, MSG_EDIT,
  MSG_SYNC, readBytes, readEdit, readType, readUint, ROLE_EDITOR, SYNC_STEP1, SYNC_STEP2, SYNC_UPDATE, type Envelope,
} from "../protocol.js";
import type { Bus } from "./bus.js";
import type { Config } from "./config.js";
import type { Conn } from "./conn.js";
import type { Logger } from "./log.js";
import type { Metrics } from "./metrics.js";
import type { Persister, Store } from "./store.js";
import { traceIdOf, type TraceSpan, type Tracing } from "./tracing.js";

export interface RoomDeps {
  cfg: Config;
  bus: Bus;
  store: Store;
  persister: Persister;
  metrics: Metrics;
  log: Logger;
  tracing: Tracing;
  /** false when a compaction of this document is already waiting (the caller keeps its counter and asks again later). */
  scheduleCompaction: (docId: string) => boolean;
  compactNow: (docId: string) => Promise<void>;
  removeRoom: (room: Room) => void;
  loadFailed: (room: Room, err: Error) => void;
}

const nowMs = () => performance.timeOrigin + performance.now();
const MSG_NAMES = ["sync", "awareness", "ack", "edit", "hello", "update_t"];

/**
 * In-memory Y.Doc of one document on one gateway, plus its local sockets, awareness and the Redis
 * subscription. Everything here can be rebuilt from Postgres: that is what makes the gateway stateless.
 */
export class Room {
  readonly doc = new Y.Doc();
  readonly awareness = new Awareness(this.doc);
  readonly conns = new Set<Conn>();
  ready = false;
  closed = false;
  publishFailed = false; // a publish failed since the last RESYNC: peers may have missed updates
  appended = 0; // rows this gateway appended since the last compaction trigger
  private sinceCompaction = 0;
  private buffered: Envelope[] = []; // Redis envelopes that arrive while we are still loading
  private waiting: Array<() => void> = []; // work queued until the room is loaded
  private idleTimer?: NodeJS.Timeout;
  private readonly channel: string;
  private readonly handler = (m: Buffer) => this.onEnvelope(m);
  // Context of the update being applied, read by the doc 'update' handler (applyUpdate is synchronous).
  private curTrace = "";
  private curRecv = 0;
  private curSpan: TraceSpan | null = null; // span whose children are the fanout and publish spans of this update
  private curPath: "local" | "remote" = "local";

  constructor(readonly docId: string, private d: RoomDeps) {
    this.channel = channelFor(docId);
    this.awareness.setLocalState(null); // the server has no presence of its own
    this.doc.on("update", this.onDocUpdate);
    this.awareness.on("update", this.onAwarenessUpdate);
    this.load().catch((e) => d.loadFailed(this, e as Error));
  }

  // ---- lifecycle ------------------------------------------------------------
  private async load() {
    // Subscribe BEFORE reading Postgres: an update published in between is buffered, not missed.
    await this.d.bus.subscribe(this.channel, this.handler);
    const { state, updates } = await this.d.store.loadDoc(this.docId);
    this.applyStored(state, updates, "load");
    this.ready = true;
    for (const env of this.buffered.splice(0)) this.applyEnvelope(env);
    for (const w of this.waiting.splice(0)) w();
    this.requestPresence();
    this.d.log.info({ msg: "room_open", doc: this.docId, rows: updates.length });
  }

  private applyStored(state: Uint8Array | null, updates: Uint8Array[], origin: string) {
    this.doc.transact(() => {
      try { if (state) Y.applyUpdate(this.doc, state, origin); } catch (e) { this.d.log.error({ msg: "load_snapshot_error", doc: this.docId, reason: (e as Error).message }); }
      for (const u of updates) {
        try { Y.applyUpdate(this.doc, u, origin); } catch (e) { this.d.log.error({ msg: "load_row_error", doc: this.docId, reason: (e as Error).message }); }
      }
    }, origin);
  }

  /** After a Redis outage messages may have been lost: read Postgres again and apply the difference. */
  async catchUp() {
    if (!this.ready || this.closed) return;
    for (let attempt = 0; attempt < 5 && !this.closed; attempt++) {
      try {
        const { state, updates } = await this.d.store.loadDoc(this.docId);
        this.curRecv = 0; this.curTrace = ""; this.curPath = "remote";
        this.applyStored(state, updates, "catchup");
        this.d.metrics.catchups.inc();
        this.requestPresence(); // awareness is not stored anywhere; peers still hold it
        this.d.log.info({ msg: "catchup", doc: this.docId, rows: updates.length });
        return;
      } catch (e) {
        this.d.log.warn({ msg: "catchup_failed", doc: this.docId, reason: (e as Error).message });
        await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
      }
    }
  }

  join(conn: Conn) {
    conn.room = this;
    this.conns.add(conn);
    clearTimeout(this.idleTimer);
    this.whenReady(() => {
      if (conn.closed) return;
      conn.send(encodeSyncStep1(Y.encodeStateVector(this.doc)));
      const ids = [...this.awareness.getStates().keys()];
      if (ids.length) conn.sendDroppable(encodeAwareness(encodeAwarenessUpdate(this.awareness, ids)));
    });
  }

  leave(conn: Conn) {
    if (!this.conns.delete(conn)) return;
    if (conn.awarenessIds.size) removeAwarenessStates(this.awareness, [...conn.awarenessIds], "disconnect");
    if (this.conns.size === 0 && !this.closed) {
      this.idleTimer = setTimeout(() => void this.close(), this.d.cfg.roomIdleMs);
    }
  }

  /** Idle close: compact if this gateway appended rows, release memory and the subscription. */
  async close(opts: { compact?: boolean } = {}) {
    if (this.closed || this.conns.size) return;
    this.closed = true;
    this.d.removeRoom(this); // first, synchronously: a new connection now creates a fresh Room
    clearTimeout(this.idleTimer);
    this.d.bus.unsubscribe(this.channel, this.handler);
    if (this.appended > 0 && opts.compact !== false) {
      try { await this.d.compactNow(this.docId); } catch { /* logged by the compactor */ }
    }
    this.d.log.info({ msg: "room_close", doc: this.docId, appended: this.appended });
    this.awareness.destroy();
    this.doc.destroy();
  }

  /** Hard stop (gateway crash simulation or load failure): no compaction. */
  destroyNow() {
    this.closed = true;
    clearTimeout(this.idleTimer);
    this.d.bus.unsubscribe(this.channel, this.handler);
    this.awareness.destroy();
    this.doc.destroy();
  }

  private whenReady(fn: () => void) { if (this.ready) fn(); else this.waiting.push(fn); }

  // ---- frames from a local socket ----------------------------------------------
  onMessage(conn: Conn, bytes: Uint8Array) {
    if (!this.ready) { this.waiting.push(() => { if (!conn.closed) this.onMessage(conn, bytes); }); return; }
    const tRecv = nowMs();
    try {
      const dec = decoder(bytes);
      const type = readType(dec);
      this.d.metrics.messages.inc({ dir: "in", type: MSG_NAMES[type] ?? "unknown" });
      switch (type) {
        case MSG_SYNC: {
          const sub = readUint(dec);
          if (sub === SYNC_STEP1) {
            conn.send(encodeSyncStep2(Y.encodeStateAsUpdate(this.doc, readBytes(dec))));
          } else if (sub === SYNC_STEP2 || sub === SYNC_UPDATE) {
            if (conn.role !== ROLE_EDITOR) return void conn.close(CLOSE.FORBIDDEN, "read-only");
            const update = readBytes(dec);
            if (update.length > MAX_UPDATE_BYTES) return void conn.close(CLOSE.PROTOCOL, "too large");
            this.apply(conn, update, "", tRecv);
            // A step2 with nothing in it is the common case on connect; it is 2 bytes and not worth a row.
            if (update.length > 2) this.persist(update);
          } else conn.close(CLOSE.PROTOCOL, "sync");
          break;
        }
        case MSG_AWARENESS:
          applyAwarenessUpdate(this.awareness, readBytes(dec), conn);
          break;
        case MSG_EDIT: {
          if (conn.role !== ROLE_EDITOR) return void conn.close(CLOSE.FORBIDDEN, "read-only");
          const { seq, traceparent, update } = readEdit(dec);
          if (update.length > MAX_UPDATE_BYTES) return void conn.close(CLOSE.PROTOCOL, "too large");
          const sp = this.d.tracing.start("gateway.edit", traceparent, { "gateway.id": this.d.cfg.gatewayId, doc: this.docId, bytes: update.length }, tRecv);
          try { this.apply(conn, update, traceparent, tRecv, sp); } catch (e) { sp?.end({ error: true }); throw e; } // a malformed update: nothing is persisted or acked
          sp?.end();
          const pw = sp && this.d.tracing.start("persist.wait", sp.traceparent, { "gateway.id": this.d.cfg.gatewayId }, nowMs());
          // ALWAYS persist, even if memory already had it (D18): memory may hold it only because another
          // gateway published it and then died before committing. The ACK means "committed in Postgres".
          this.persist(update, (batch) => {
            const ms = nowMs() - tRecv;
            this.d.metrics.ackSeconds.observe(ms / 1000);
            conn.sendAck(seq);
            if (pw) {
              pw.end({ "batch.size": batch });
              this.d.log.info({ msg: "traced_edit", doc: this.docId, conn: conn.id, ms: Math.round(ms * 10) / 10, trace_id: traceIdOf(traceparent) });
            }
          });
          break;
        }
        default:
          this.d.metrics.messages.inc({ dir: "in", type: "unknown" });
      }
    } catch (e) {
      this.d.log.warn({ msg: "bad_frame", doc: this.docId, conn: conn.id, reason: (e as Error).message });
      conn.close(CLOSE.PROTOCOL, "bad frame");
    }
  }

  private apply(conn: Conn, update: Uint8Array, traceparent: string, tRecv: number, span: TraceSpan | null = null) {
    this.curTrace = traceparent;
    this.curSpan = span;
    this.curRecv = tRecv;
    this.curPath = "local";
    try { Y.applyUpdate(this.doc, update, conn); } finally { this.curTrace = ""; this.curSpan = null; }
  }

  /** Called when a compaction of this document finished: appends that arrived meanwhile may already be due again. */
  recheckCompaction() {
    if (!this.closed && this.sinceCompaction >= this.d.cfg.compactEvery && this.d.scheduleCompaction(this.docId)) this.sinceCompaction = 0;
  }

  private persist(update: Uint8Array, onDurable?: (batchSize: number) => void) {
    // Copy: `update` is a view into the socket's receive buffer.
    this.d.persister.enqueue(this.docId, update.slice(), (batch) => {
      // Count COMMITTED rows: a compaction can only fold what is already in Postgres.
      if (++this.sinceCompaction >= this.d.cfg.compactEvery && this.d.scheduleCompaction(this.docId)) this.sinceCompaction = 0;
      onDurable?.(batch);
    });
    this.appended++;
  }

  // ---- fan-out ---------------------------------------------------------------
  private onDocUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === "load") return; // the room is not serving anyone yet
    // Trace context: with tracing on, recipients get the fanout span as parent; with it off the incoming
    // traceparent is passed along unchanged, so a gateway without tracing does not break a trace.
    const gid = this.d.cfg.gatewayId;
    const recipients = this.conns.size - (this.conns.has(origin as Conn) ? 1 : 0); // the author does not get its own edit back
    const fan = this.curSpan && recipients > 0 ? this.d.tracing.start("gateway.fanout", this.curSpan.traceparent, { "gateway.id": gid, recipients }) : null;
    const tp = fan?.traceparent ?? this.curTrace;
    const frame = tp ? encodeUpdateT(tp, update) : encodeSyncUpdate(update);
    const m = this.d.metrics;
    for (const c of this.conns) {
      if (c === origin) continue; // the author does not get its own edit back
      c.send(frame);
      if (this.curRecv > 0) m.syncLatency.observe({ path: this.curPath }, (nowMs() - this.curRecv) / 1000);
    }
    fan?.end();
    m.messages.inc({ dir: "out", type: "sync" }, this.conns.size);
    // Updates that came from Redis or from a catch-up are never published again: no loops.
    if (origin !== "redis" && origin !== "catchup") {
      const pub = this.curSpan && this.d.tracing.start("redis.publish", this.curSpan.traceparent, { "gateway.id": gid, bytes: update.length });
      this.d.bus.publish(this.channel, encodeEnvelope({
        kind: ENV_UPDATE, origin: gid, tRecvMs: this.curRecv, traceparent: pub?.traceparent ?? this.curTrace, payload: update,
      }), () => { this.publishFailed = true; pub?.end({ error: true }); }, () => pub?.end());
    }
  };

  private onAwarenessUpdate = (
    { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ) => {
    const changed = added.concat(updated, removed);
    const isConn = typeof origin === "object" && origin !== null && "awarenessIds" in origin;
    if (isConn) {
      const c = origin as Conn;
      for (const id of added) c.awarenessIds.add(id);
      for (const id of removed) c.awarenessIds.delete(id);
    }
    const payload = encodeAwarenessUpdate(this.awareness, changed);
    const frame = encodeAwareness(payload);
    for (const c of this.conns) if (c !== origin) c.sendDroppable(frame);
    if (isConn || origin === "disconnect") {
      this.d.bus.publish(this.channel, encodeEnvelope({
        kind: ENV_AWARENESS, origin: this.d.cfg.gatewayId, tRecvMs: 0, traceparent: "", payload,
      }));
    }
  };

  /** Presence lives only in memory of the gateways that hold the sockets, so a fresh room asks them for it. */
  private requestPresence() {
    this.d.bus.publish(this.channel, encodeEnvelope({
      kind: ENV_PRESENCE_REQ, origin: this.d.cfg.gatewayId, tRecvMs: 0, traceparent: "", payload: new Uint8Array(0),
    }));
  }

  private answerPresence() {
    const ids = [...this.conns].flatMap((c) => [...c.awarenessIds]);
    if (!ids.length) return;
    this.d.bus.publish(this.channel, encodeEnvelope({
      kind: ENV_AWARENESS, origin: this.d.cfg.gatewayId, tRecvMs: 0, traceparent: "", payload: encodeAwarenessUpdate(this.awareness, ids),
    }));
  }

  /**
   * Publisher side of the outage story. Updates whose publish failed were never delivered to ANY other
   * gateway. Once the publisher works again we tell the peers to read Postgres; we first wait until
   * everything we queued is committed, otherwise their read could miss the very updates they need.
   */
  async resyncPeers() {
    if (!this.publishFailed || this.closed) return;
    this.publishFailed = false;
    await this.d.persister.whenFlushed();
    this.d.bus.publish(this.channel, encodeEnvelope({
      kind: ENV_RESYNC, origin: this.d.cfg.gatewayId, tRecvMs: 0, traceparent: "", payload: new Uint8Array(0),
    }), () => { this.publishFailed = true; });
  }

  // ---- from Redis ------------------------------------------------------------
  private onEnvelope(m: Buffer) {
    let env: Envelope;
    try { env = decodeEnvelope(m); } catch (e) { this.d.log.warn({ msg: "bad_envelope", reason: (e as Error).message }); return; }
    if (env.origin === this.d.cfg.gatewayId) return; // our own publish coming back
    if (!this.ready) this.buffered.push(env);
    else this.applyEnvelope(env);
  }

  private applyEnvelope(env: Envelope) {
    try {
      if (env.kind === ENV_UPDATE) {
        this.curTrace = env.traceparent; this.curRecv = env.tRecvMs; this.curPath = "remote";
        this.curSpan = this.d.tracing.start("gateway.redis_receive", env.traceparent, { "gateway.id": this.d.cfg.gatewayId, doc: this.docId, bytes: env.payload.length });
        try { Y.applyUpdate(this.doc, env.payload, "redis"); } finally { this.curTrace = ""; this.curSpan?.end(); this.curSpan = null; }
      } else if (env.kind === ENV_AWARENESS) {
        applyAwarenessUpdate(this.awareness, env.payload, "redis");
      } else if (env.kind === ENV_RESYNC) {
        void this.catchUp();
      } else if (env.kind === ENV_PRESENCE_REQ) {
        this.answerPresence();
      }
    } catch (e) {
      this.d.log.warn({ msg: "bad_envelope", doc: this.docId, reason: (e as Error).message });
    }
  }
}

