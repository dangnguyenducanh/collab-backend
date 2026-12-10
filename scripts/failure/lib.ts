// Pure helpers of the failure harness (no I/O), so that unit tests can pin them.
import * as Y from "yjs";

export interface AckItem { doc: string; client: number; clock: number; len: number; del?: boolean }

/** The Yjs ids inside one acknowledged update: what the verifier has to find in Postgres. */
export function itemsOf(doc: string, update: Uint8Array): AckItem[] {
  const d = Y.decodeUpdate(update);
  const items: AckItem[] = [];
  for (const s of d.structs) if ("content" in s) items.push({ doc, client: s.id.client, clock: s.id.clock, len: s.length });
  for (const [client, ranges] of d.ds.clients) for (const r of ranges) items.push({ doc, client, clock: r.clock, len: r.len, del: true });
  return items;
}

/** Percentile by nearest rank on a copy; NaN for an empty list. */
export function pct(xs: number[], p: number): number {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

const TOKEN = /(\d{13}):(\d+);/g;
/** Creation times (ms) of every editor token that an update inserted. Tokens are `<13-digit ms>:<client index>;`. */
export function tokenTimes(update: Uint8Array): number[] {
  const out: number[] = [];
  for (const s of Y.decodeUpdate(update).structs) {
    const str = (s as unknown as { content?: { str?: unknown } }).content?.str;
    if (typeof str !== "string") continue;
    for (const m of str.matchAll(TOKEN)) out.push(Number(m[1]));
  }
  return out;
}

/** Last receive time (ms, relative to `faultAt`) of a token that arrived later than `limitMs` after its creation; 0 if none. */
export function lateUntil(samples: Array<{ recv: number; lag: number }>, faultAt: number, limitMs: number): number {
  let last = 0;
  for (const s of samples) if (s.recv >= faultAt && s.lag > limitMs) last = Math.max(last, s.recv - faultAt);
  return last;
}

/** Number of documents whose gateway differs between two placements, and whether all of them were on `dead`. */
export function placementDiff(before: Record<string, string>, after: Record<string, string>, dead: string) {
  const moved = Object.keys(before).filter((d) => after[d] !== undefined && after[d] !== before[d]);
  const onDead = Object.keys(before).filter((d) => before[d] === dead);
  return { moved: moved.length, on_dead: onDead.length, only_dead_moved: moved.every((d) => before[d] === dead), all_dead_moved: onDead.every((d) => moved.includes(d)) };
}

export const median = (xs: number[]) => pct(xs, 50);
export const spread = (xs: number[]) => (xs.length ? { median: median(xs), min: Math.min(...xs), max: Math.max(...xs) } : null);
