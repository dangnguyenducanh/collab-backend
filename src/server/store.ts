import pg from "pg";
import * as Y from "yjs";
import type { Logger } from "./log.js";

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type Role = "editor" | "viewer";
export interface DocRow { id: string; title: string; owner: string; linkAccess: "none" | "view" | "edit" }
export interface LoadedDoc { state: Uint8Array | null; uptoSeq: number; updates: Uint8Array[] }

/**
 * O1: several updates of the same document inside one group-commit batch become ONE row (fewer rows to insert,
 * to compact and to load). Order between documents does not matter; a merge that throws keeps the rows as they are.
 */
export function mergeRowsPerDoc(docs: string[], updates: Uint8Array[]): { docs: string[]; updates: Uint8Array[] } {
  const by = new Map<string, Uint8Array[]>();
  for (let i = 0; i < docs.length; i++) (by.get(docs[i]) ?? by.set(docs[i], []).get(docs[i])!).push(updates[i]);
  const od: string[] = [], ou: Uint8Array[] = [];
  for (const [d, us] of by) {
    let merged: Uint8Array[] = us;
    if (us.length > 1) { try { merged = [Y.mergeUpdates(us)]; } catch { /* keep the single rows */ } }
    for (const u of merged) { od.push(d); ou.push(u); }
  }
  return { docs: od, updates: ou };
}

const buf = (u: Uint8Array) => Buffer.from(u.buffer, u.byteOffset, u.byteLength);

// Everything that touches Postgres, except the group-commit queue (Persister below).
export class Store {
  readonly pool: pg.Pool;
  constructor(databaseUrl: string, opts: { max: number; queryTimeoutMs: number }, log?: Logger) {
    this.pool = new pg.Pool({
      connectionString: databaseUrl,
      max: opts.max,
      connectionTimeoutMillis: 2000, // a partitioned Postgres must fail fast, not hang
      query_timeout: opts.queryTimeoutMs,
      keepAlive: true,
      idleTimeoutMillis: 30_000,
    });
    // An idle client can die (Postgres restart, network cut); without a handler that is an uncaught exception.
    this.pool.on("error", (e) => log?.warn({ msg: "pg_pool_error", reason: e.message }));
  }

  async close() { await this.pool.end(); }
  async ping() { await this.pool.query("SELECT 1"); }

  /**
   * Snapshot + log tail in ONE statement. A single statement sees one MVCC snapshot, so a
   * compaction that commits between two separate reads cannot make the reader miss rows.
   */
  async loadDoc(docId: string): Promise<LoadedDoc> {
    const r = await this.pool.query<{ k: number; seq: string; update: Buffer }>(
      `SELECT 0 AS k, upto_seq AS seq, state AS update FROM doc_snapshots WHERE doc_id = $1
       UNION ALL
       SELECT 1, seq, update FROM doc_updates
        WHERE doc_id = $1 AND seq > COALESCE((SELECT upto_seq FROM doc_snapshots WHERE doc_id = $1), 0)
       ORDER BY k, seq`,
      [docId],
    );
    let state: Uint8Array | null = null;
    let uptoSeq = 0;
    const updates: Uint8Array[] = [];
    for (const row of r.rows) {
      if (row.k === 0) { state = row.update; uptoSeq = Number(row.seq); } else updates.push(row.update);
    }
    return { state, uptoSeq, updates };
  }

  /** The text of a document, rebuilt from Postgres only (used by tests and the REST endpoint). */
  async text(docId: string): Promise<string> {
    const { state, updates } = await this.loadDoc(docId);
    const doc = new Y.Doc();
    if (state) Y.applyUpdate(doc, state);
    for (const u of updates) Y.applyUpdate(doc, u);
    const t = doc.getText("t").toString();
    doc.destroy();
    return t;
  }

  async appendBatch(docs: string[], updates: Uint8Array[], gatewayId: string): Promise<void> {
    // pg serialises an array of Buffer as a bytea[] literal; a plain Uint8Array would be stringified.
    await this.pool.query("SELECT append_updates($1::uuid[], $2::bytea[], $3::text)", [docs, updates.map(buf), gatewayId]);
  }

  /**
   * Fold the log into the snapshot (SPEC 5.5). The exclusive advisory lock waits for every in-flight
   * appender (they hold the shared lock from before they allocate a seq until commit), so no row with
   * a lower seq can still be uncommitted when we read, and `DELETE seq <= max` cannot erase one.
   */
  async compact(docId: string): Promise<{ result: "compacted" | "noop" | "locked"; rows: number }> {
    const c = await this.pool.connect();
    let broken = false;
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL lock_timeout = '2s'");
      try {
        await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", [docId]);
      } catch (e) {
        await c.query("ROLLBACK");
        if ((e as { code?: string }).code === "55P03") return { result: "locked", rows: 0 }; // lock_not_available
        throw e;
      }
      const snap = await c.query<{ upto_seq: string; state: Buffer }>("SELECT upto_seq, state FROM doc_snapshots WHERE doc_id = $1", [docId]);
      const upto = snap.rows.length ? Number(snap.rows[0].upto_seq) : 0;
      const rows = await c.query<{ seq: string; update: Buffer }>(
        "SELECT seq, update FROM doc_updates WHERE doc_id = $1 AND seq > $2 ORDER BY seq", [docId, upto]);
      if (rows.rows.length === 0) { await c.query("ROLLBACK"); return { result: "noop", rows: 0 }; }
      const parts: Uint8Array[] = snap.rows.length ? [snap.rows[0].state] : [];
      for (const r of rows.rows) parts.push(r.update);
      const merged = Y.mergeUpdates(parts);
      const maxSeq = Number(rows.rows[rows.rows.length - 1].seq);
      await c.query(
        `INSERT INTO doc_snapshots (doc_id, upto_seq, state, updated_at) VALUES ($1, $2, $3, now())
         ON CONFLICT (doc_id) DO UPDATE SET upto_seq = EXCLUDED.upto_seq, state = EXCLUDED.state, updated_at = now()`,
        [docId, maxSeq, buf(merged)]);
      await c.query("DELETE FROM doc_updates WHERE doc_id = $1 AND seq <= $2", [docId, maxSeq]);
      await c.query("COMMIT");
      return { result: "compacted", rows: rows.rows.length };
    } catch (e) {
      broken = true; // do not return a client in an unknown transaction state to the pool
      try { await c.query("ROLLBACK"); } catch { /* connection may be gone */ }
      throw e;
    } finally {
      c.release(broken);
    }
  }

  // ---- documents and access -------------------------------------------------
  async createDoc(id: string, title: string, owner: string, linkAccess: string): Promise<DocRow> {
    const r = await this.pool.query("INSERT INTO docs (id, title, owner, link_access) VALUES ($1, $2, $3, $4) RETURNING id, title, owner, link_access", [id, title, owner, linkAccess]);
    return rowToDoc(r.rows[0]);
  }
  async getDoc(id: string): Promise<DocRow | null> {
    const r = await this.pool.query("SELECT id, title, owner, link_access FROM docs WHERE id = $1", [id]);
    return r.rows.length ? rowToDoc(r.rows[0]) : null;
  }
  async setMember(docId: string, userId: string, role: Role) {
    await this.pool.query(
      "INSERT INTO doc_members (doc_id, user_id, role) VALUES ($1, $2, $3) ON CONFLICT (doc_id, user_id) DO UPDATE SET role = EXCLUDED.role",
      [docId, userId, role]);
  }
  /** owner/member role, else the link level, else forbidden; "missing" if the document does not exist. */
  async access(docId: string, userId: string): Promise<Role | "forbidden" | "missing"> {
    const r = await this.pool.query<{ owner: string; link_access: string; role: Role | null }>(
      `SELECT d.owner, d.link_access, m.role FROM docs d
         LEFT JOIN doc_members m ON m.doc_id = d.id AND m.user_id = $2 WHERE d.id = $1`, [docId, userId]);
    if (!r.rows.length) return "missing";
    const { owner, link_access, role } = r.rows[0];
    if (owner === userId) return "editor";
    if (role) return role;
    if (link_access === "edit") return "editor";
    if (link_access === "view") return "viewer";
    return "forbidden";
  }
}

const rowToDoc = (r: { id: string; title: string; owner: string; link_access: "none" | "view" | "edit" }): DocRow =>
  ({ id: r.id, title: r.title, owner: r.owner, linkAccess: r.link_access });

// ---------------------------------------------------------------------------------------------
// Group commit (SPEC 5.3). One flush loop, one batch in flight; whatever arrives during the round
// trip becomes the next batch, so batching emerges under load without a timer.
// ---------------------------------------------------------------------------------------------
interface Entry { docId: string; update: Uint8Array; onDurable?: (batchSize: number) => void }

export interface PersisterHooks {
  onBatch?: (size: number, seconds: number) => void;
  onError?: (e: Error) => void;
  onPressure?: (high: boolean) => void;
  onDepth?: (n: number) => void;
}

export class Persister {
  private queue: Entry[] = [];
  private bytes = 0;
  private running = false;
  private stopped = false;
  private pressure = false;
  private idle: Array<() => void> = [];

  constructor(
    private append: (docs: string[], updates: Uint8Array[]) => Promise<void>,
    private opts: { batchMax: number; batchBytes: number; queueMax: number; queueBytes: number },
    private hooks: PersisterHooks = {},
  ) {}

  get depth() { return this.queue.length; }

  /** Queue an update. `onDurable` runs after the batch containing it has committed. */
  enqueue(docId: string, update: Uint8Array, onDurable?: (batchSize: number) => void) {
    this.queue.push({ docId, update, onDurable });
    this.bytes += update.length;
    this.hooks.onDepth?.(this.queue.length);
    if (!this.pressure && (this.queue.length > this.opts.queueMax || this.bytes > this.opts.queueBytes)) {
      this.pressure = true;
      this.hooks.onPressure?.(true);
    }
    void this.run();
  }

  private async run() {
    if (this.running) return;
    this.running = true;
    let backoff = 100;
    try {
      while (this.queue.length && !this.stopped) {
        // Take a prefix but leave it in the queue until it commits: a failed attempt retries the same prefix.
        let n = 0, b = 0;
        while (n < this.queue.length && n < this.opts.batchMax && (n === 0 || b + this.queue[n].update.length <= this.opts.batchBytes)) {
          b += this.queue[n].update.length; n++;
        }
        const batch = this.queue.slice(0, n);
        const t0 = performance.now();
        try {
          await this.append(batch.map((e) => e.docId), batch.map((e) => e.update));
        } catch (e) {
          this.hooks.onError?.(e as Error);
          await new Promise((r) => setTimeout(r, backoff * (0.5 + Math.random())));
          backoff = Math.min(backoff * 2, 2000);
          continue;
        }
        backoff = 100;
        this.queue.splice(0, n);
        this.bytes -= b;
        this.hooks.onBatch?.(n, (performance.now() - t0) / 1000);
        this.hooks.onDepth?.(this.queue.length);
        for (const e of batch) {
          try { e.onDurable?.(n); } catch { /* a closed socket must not stall the loop */ }
        }
        if (this.pressure && this.queue.length < this.opts.queueMax / 2 && this.bytes < this.opts.queueBytes / 2) {
          this.pressure = false;
          this.hooks.onPressure?.(false);
        }
      }
    } finally {
      this.running = false;
      if (!this.queue.length) { const w = this.idle; this.idle = []; w.forEach((f) => f()); }
    }
  }

  /** Resolves when everything queued so far is committed (entries commit in order, so the last one is enough). */
  whenFlushed(): Promise<void> {
    const last = this.queue[this.queue.length - 1];
    if (!last) return Promise.resolve();
    return new Promise((resolve) => {
      const prev = last.onDurable;
      last.onDurable = (n) => { prev?.(n); resolve(); };
    });
  }

  /** Resolves when the queue is empty, or after `timeoutMs` (shutdown must not hang on a dead Postgres). */
  drain(timeoutMs: number): Promise<boolean> {
    if (!this.queue.length && !this.running) return Promise.resolve(true);
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), timeoutMs);
      this.idle.push(() => { clearTimeout(t); resolve(true); });
    });
  }

  /** Crash simulation / hard stop: nothing more is written, waiters are not called. */
  stop() { this.stopped = true; }
}
