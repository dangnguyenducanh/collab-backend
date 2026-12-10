// Client side of the protocol, used unchanged by the browser bundle, the integration tests and the
// failure harness. Its one job: never forget an edit that the server has not acknowledged.
import * as Y from "yjs";
import {
  applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates, type Awareness,
} from "y-protocols/awareness";
import {
  CLOSE, decoder, encodeAwareness, encodeEdit, encodeSyncStep1, encodeSyncStep2, MSG_ACK, MSG_AWARENESS, MSG_HELLO,
  MSG_SYNC, MSG_UPDATE_T, readBytes, readHello, readString, readType, readUint, ROLE_EDITOR, SYNC_STEP1, SYNC_STEP2,
  SYNC_UPDATE,
} from "../protocol.js";

export type Status = "connecting" | "syncing" | "synced" | "offline" | "stopped";

interface WsLike {
  binaryType: string;
  readyState: number;
  send(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}
export type WebSocketCtor = new (url: string, opts?: { headers?: Record<string, string> }) => WsLike;

export interface ProviderOptions {
  /** e.g. "ws://127.0.0.1:18741" (no path) */
  url: string;
  docId: string;
  tokenProvider: () => Promise<string>;
  doc: Y.Doc;
  awareness?: Awareness;
  WebSocketImpl?: WebSocketCtor;
  /** Browsers cannot set headers on a WebSocket, so the token goes in the query string there. */
  tokenInQuery?: boolean;
  /** Test hook: no automatic reconnect. */
  reconnect?: boolean;
}

type Listener = (...args: any[]) => void; // eslint-disable-line @typescript-eslint/no-explicit-any

export class CollabProvider {
  readonly doc: Y.Doc;
  readonly awareness?: Awareness;
  status: Status = "connecting";
  gatewayId = "";
  role = ROLE_EDITOR;
  synced = false;
  /** Updates that were made locally and not yet acknowledged (seq -> update). */
  readonly pending = new Map<number, Uint8Array>();
  private seq = 0;
  private ws: WsLike | null = null;
  private attempts = 0;
  private stopped = false;
  private timer?: ReturnType<typeof setTimeout>;
  private listeners = new Map<string, Set<Listener>>();
  private opts: Required<Pick<ProviderOptions, "tokenInQuery" | "reconnect">> & ProviderOptions;

  constructor(opts: ProviderOptions) {
    this.opts = { tokenInQuery: typeof window !== "undefined", reconnect: true, ...opts };
    this.doc = opts.doc;
    this.awareness = opts.awareness;
    this.doc.on("update", this.onDocUpdate);
    this.awareness?.on("update", this.onAwarenessUpdate);
  }

  on(event: "status" | "acked" | "hello" | "close" | "pending" | "traced", fn: Listener) {
    let s = this.listeners.get(event);
    if (!s) this.listeners.set(event, (s = new Set()));
    s.add(fn);
    return () => s!.delete(fn);
  }
  private emit(event: string, ...args: unknown[]) { this.listeners.get(event)?.forEach((f) => f(...args)); }
  private setStatus(s: Status) { if (this.status !== s) { this.status = s; this.emit("status", s); } }

  connect() { this.stopped = false; void this.open(); }

  /** Wait until the provider is synced and has nothing unacknowledged (tests, harness quiescence). */
  async whenIdle(timeoutMs: number): Promise<boolean> {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (this.synced && this.pending.size === 0) return true;
      await new Promise((r) => setTimeout(r, 25));
    }
    return false;
  }

  destroy() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.doc.off("update", this.onDocUpdate);
    this.awareness?.off("update", this.onAwarenessUpdate);
    const ws = this.ws;
    this.ws = null;
    if (ws) { ws.onclose = null; ws.onmessage = null; ws.onerror = null; try { ws.close(CLOSE.NORMAL); } catch { /* ignore */ } }
    this.setStatus("stopped");
  }

  /** Close the socket without stopping: the reconnect logic takes over (simulates a dropped link). */
  dropConnection() { this.ws?.close(4000, "test"); }

  // ---- connection ---------------------------------------------------------------
  private async open() {
    if (this.stopped) return;
    this.setStatus("connecting");
    let token: string;
    try { token = await this.opts.tokenProvider(); } catch { return this.scheduleReconnect(); }
    if (this.stopped) return;
    const base = `${this.opts.url}/ws/${this.opts.docId}`;
    const Impl = this.opts.WebSocketImpl ?? (globalThis as unknown as { WebSocket: WebSocketCtor }).WebSocket;
    let ws: WsLike;
    try {
      ws = this.opts.tokenInQuery ? new Impl(`${base}?token=${encodeURIComponent(token)}`) : new Impl(base, { headers: { authorization: `Bearer ${token}` } });
    } catch { return this.scheduleReconnect(); }
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    ws.onmessage = (ev) => { if (this.ws === ws) this.onMessage(new Uint8Array(ev.data as ArrayBuffer)); };
    ws.onerror = () => { /* the close event follows */ };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.synced = false;
      this.setStatus("offline");
      // Other clients' presence is stale while we are not connected (y-websocket does the same).
      if (this.awareness) {
        const others = [...this.awareness.getStates().keys()].filter((id) => id !== this.doc.clientID);
        if (others.length) removeAwarenessStates(this.awareness, others, this);
      }
      this.emit("close", ev.code);
      if (ev.code === CLOSE.FORBIDDEN || ev.code === CLOSE.NOT_FOUND) { this.stopped = true; this.setStatus("stopped"); return; }
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect() {
    if (this.stopped || !this.opts.reconnect) return;
    // Full jitter, 100 ms * 2^n capped at 5 s: after a gateway dies its clients must not all come back in the same millisecond.
    const cap = Math.min(5000, 100 * 2 ** this.attempts++);
    this.timer = setTimeout(() => void this.open(), Math.random() * cap);
  }

  private send(frame: Uint8Array) { if (this.ws && this.ws.readyState === 1) this.ws.send(frame); }

  private onMessage(bytes: Uint8Array) {
    try {
      const d = decoder(bytes);
      switch (readType(d)) {
        case MSG_HELLO: {
          const h = readHello(d);
          this.gatewayId = h.gatewayId;
          this.role = h.role;
          this.attempts = 0;
          this.setStatus("syncing");
          this.emit("hello", h);
          // Ask for what we miss, announce our presence, and resend everything not yet acknowledged.
          this.send(encodeSyncStep1(Y.encodeStateVector(this.doc)));
          this.sendLocalAwareness();
          this.resendPending();
          break;
        }
        case MSG_SYNC: {
          const sub = readUint(d);
          if (sub === SYNC_STEP1) {
            // A viewer must not send updates (the server would close with 4403).
            if (this.role === ROLE_EDITOR) this.send(encodeSyncStep2(Y.encodeStateAsUpdate(this.doc, readBytes(d))));
          } else if (sub === SYNC_STEP2 || sub === SYNC_UPDATE) {
            Y.applyUpdate(this.doc, readBytes(d), this);
            if (sub === SYNC_STEP2 && !this.synced) { this.synced = true; this.setStatus("synced"); }
          }
          break;
        }
        case MSG_UPDATE_T: {
          const tp = readString(d);
          Y.applyUpdate(this.doc, readBytes(d), this);
          this.emit("traced", tp);
          break;
        }
        case MSG_AWARENESS:
          if (this.awareness) applyAwarenessUpdate(this.awareness, readBytes(d), this);
          break;
        case MSG_ACK: {
          const seq = readUint(d);
          const u = this.pending.get(seq);
          if (u) { this.pending.delete(seq); this.emit("acked", seq, u); this.emit("pending", this.pending.size); }
          break;
        }
        default: // unknown types are ignored: old clients and new servers stay compatible
      }
    } catch { this.ws?.close(CLOSE.PROTOCOL, "bad frame"); }
  }

  // ---- local changes ------------------------------------------------------------
  private onDocUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin === this) return; // came from the server
    const seq = ++this.seq;
    this.pending.set(seq, update);
    this.emit("pending", this.pending.size);
    if (this.synced || this.status === "syncing") this.sendEdit(seq, update);
  };

  private sendEdit(seq: number, update: Uint8Array) {
    if (this.role !== ROLE_EDITOR) return;
    this.send(encodeEdit(seq, "", update));
  }

  /** Public so the trace tool can send one edit with a traceparent. */
  sendTracedEdit(update: Uint8Array, traceparent: string) {
    const seq = ++this.seq;
    this.pending.set(seq, update);
    this.send(encodeEdit(seq, traceparent, update));
    return seq;
  }

  /**
   * After every (re)connect: merge all unacknowledged updates into one and send it as a single EDIT.
   * Updates are idempotent, so the server (or peers) having some of them already is harmless; resending
   * is what makes it impossible to lose an edit the server never acknowledged.
   */
  private resendPending() {
    if (this.pending.size === 0 || this.role !== ROLE_EDITOR) return;
    const ordered = [...this.pending.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]);
    const merged = ordered.length === 1 ? ordered[0] : Y.mergeUpdates(ordered);
    this.pending.clear();
    const seq = ++this.seq;
    this.pending.set(seq, merged);
    this.send(encodeEdit(seq, "", merged));
  }

  // ---- awareness ----------------------------------------------------------------
  private sendLocalAwareness() {
    if (this.awareness && this.awareness.getLocalState() !== null) {
      this.send(encodeAwareness(encodeAwarenessUpdate(this.awareness, [this.doc.clientID])));
    }
  }

  private onAwarenessUpdate = (
    { added, updated, removed }: { added: number[]; updated: number[]; removed: number[] },
    origin: unknown,
  ) => {
    if (origin === this || !this.awareness) return;
    this.send(encodeAwareness(encodeAwarenessUpdate(this.awareness, added.concat(updated, removed))));
  };
}
