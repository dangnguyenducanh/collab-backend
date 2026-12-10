import { Redis } from "ioredis";
import type { Logger } from "./log.js";

type Handler = (message: Buffer) => void;

/**
 * Redis pub/sub as a fan-out bus (SPEC 5.4). Redis never holds state: it loses messages when it
 * restarts, so after every reconnect the owner of a room reads Postgres again (onReconnect).
 *
 * Own bookkeeping instead of ioredis autoResubscribe: `wanted` is the set of channels the rooms
 * need; on every `ready` we SUBSCRIBE to all of them first and only then run the reconnect
 * callbacks, so nothing published after the catch-up read can be missed.
 */
export class Bus {
  private pub: Redis;
  private sub: Redis;
  private handlers = new Map<string, Set<Handler>>();
  private reconnectCbs: Array<() => void> = [];
  private readyCount = 0;
  connected = false;
  onState?: (up: boolean) => void;
  onPublishError?: () => void;
  private pubReadyCbs: Array<() => void> = [];
  lastOkMs = 0;

  constructor(url: string, private log?: Logger) {
    // retryStrategy: keep trying forever, at most every 2 s.
    const common = { retryStrategy: (n: number) => Math.min(n * 100, 2000), maxRetriesPerRequest: 1 };
    // The publisher must fail fast during an outage: acks depend only on Postgres, never on Redis.
    this.pub = new Redis(url, { ...common, enableOfflineQueue: false });
    this.sub = new Redis(url, { ...common, enableOfflineQueue: false, autoResubscribe: false });
    this.pub.on("error", () => { /* counted at publish; ioredis reconnects by itself */ });
    this.pub.on("ready", () => { for (const cb of this.pubReadyCbs) cb(); });
    this.sub.on("error", () => {});
    this.sub.on("ready", () => void this.onReady());
    this.sub.on("close", () => { if (this.connected) { this.connected = false; this.onState?.(false); this.log?.warn({ msg: "redis_state", state: "down" }); } });
    this.sub.on("messageBuffer", (channel: Buffer, message: Buffer) => {
      const hs = this.handlers.get(channel.toString());
      if (hs) for (const h of hs) h(message);
    });
  }

  private async onReady() {
    const first = this.readyCount++ === 0;
    const channels = [...this.handlers.keys()];
    try {
      if (channels.length) await this.sub.subscribe(...channels);
    } catch { return; /* connection dropped again; the next ready retries */ }
    this.connected = true;
    this.lastOkMs = Date.now();
    this.onState?.(true);
    this.log?.info({ msg: "redis_state", state: "up", first });
    if (!first) for (const cb of this.reconnectCbs) cb();
  }

  async waitReady(timeoutMs: number) {
    const t0 = Date.now();
    while (!this.connected && Date.now() - t0 < timeoutMs) await new Promise((r) => setTimeout(r, 25));
  }

  /** The publisher connection is usable again (also fires once at startup). */
  onPublisherReady(cb: () => void) { this.pubReadyCbs.push(cb); }

  /** Called after a reconnect, once all channels are subscribed again. */
  onReconnect(cb: () => void) { this.reconnectCbs.push(cb); }

  /** Register interest; resolves once Redis confirmed, or immediately when Redis is down (resubscribed on ready). */
  async subscribe(channel: string, h: Handler) {
    let hs = this.handlers.get(channel);
    const fresh = !hs;
    if (!hs) this.handlers.set(channel, (hs = new Set()));
    hs.add(h);
    if (fresh && this.connected) {
      try { await this.sub.subscribe(channel); } catch { /* down: onReady will subscribe */ }
    }
  }

  unsubscribe(channel: string, h: Handler) {
    const hs = this.handlers.get(channel);
    if (!hs) return;
    hs.delete(h);
    if (hs.size === 0) {
      this.handlers.delete(channel);
      if (this.connected) this.sub.unsubscribe(channel).catch(() => {});
    }
  }

  /** Fire and forget. `onFail` lets the room remember that peers may have missed something. */
  publish(channel: string, payload: Uint8Array, onFail?: () => void, onOk?: () => void) {
    this.pub.publish(channel, Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)).then(
      () => { this.lastOkMs = Date.now(); onOk?.(); },
      () => { this.onPublishError?.(); onFail?.(); },
    );
  }

  async ping(): Promise<boolean> {
    try { return (await this.pub.ping()) === "PONG"; } catch { return false; }
  }

  async close() {
    this.pub.disconnect();
    this.sub.disconnect();
  }
}
