import type { WebSocket } from "ws";
import { CLOSE, encodeAck } from "../protocol.js";
import type { Room } from "./room.js";

export interface ConnLimits { bufferSoft: number; bufferHard: number; ratePerSec: number; burst: number }

/** One authenticated WebSocket attached to one document. */
export class Conn {
  room?: Room;
  closed = false;
  alive = true; // cleared by the ping loop, set again by a pong
  readonly awarenessIds = new Set<number>();
  private tokens: number;
  private lastRefill = performance.now();
  expTimer?: NodeJS.Timeout;

  constructor(
    readonly id: string,
    readonly ws: WebSocket,
    readonly user: string,
    readonly name: string,
    readonly role: number,
    private limits: ConnLimits,
    private onBytesOut: (n: number) => void,
  ) {
    this.tokens = limits.burst;
  }

  /** Token bucket: ratePerSec refilled continuously, burst capacity. False = over the limit. */
  allow(): boolean {
    const now = performance.now();
    this.tokens = Math.min(this.limits.burst, this.tokens + ((now - this.lastRefill) / 1000) * this.limits.ratePerSec);
    this.lastRefill = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  /** Updates and acks must not be dropped: past the hard limit the client is too slow, so it is closed and resyncs. */
  send(frame: Uint8Array) {
    if (this.closed || this.ws.readyState !== 1) return;
    if (this.ws.bufferedAmount > this.limits.bufferHard) { this.close(CLOSE.TRY_AGAIN, "slow consumer"); return; }
    this.onBytesOut(frame.length);
    this.ws.send(frame, { binary: true });
  }

  /** Awareness is soft state: drop it for a slow socket instead of queueing it. */
  sendDroppable(frame: Uint8Array) {
    if (this.ws.bufferedAmount > this.limits.bufferSoft) return;
    this.send(frame);
  }

  sendAck(seq: number) { this.send(encodeAck(seq)); }

  close(code: number, reason = "") {
    if (this.closed) return;
    this.closed = true; // set first: close() may re-enter through the 'close' event
    try { this.ws.close(code, reason.slice(0, 100)); } catch { /* already closing */ }
  }
}
