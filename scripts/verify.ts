// Mechanical "no lost edits" audit (SPEC 9.6).
//
// For every document: merge snapshot + remaining log from Postgres into one update, read its state
// vector, and check that every ACKNOWLEDGED item (client, clock, len) is inside it. A state vector
// entry is the contiguous prefix of a client's clock, so a hole in the log also fails the check.
// Acknowledged deletions are checked against the merged delete set.
//
// Input lines:  JSONL {doc, client, clock, len[, del: true]}   (failure harness: acks.jsonl)
//          or   k6 log lines  ACKED {"c":clientId,"d":docId,"n":clockEnd}  (n = acked clock end)
// CLI: tsx scripts/verify.ts --acks <file> [--out result.json]   (DATABASE_URL in the environment)
import fs from "node:fs";
import * as Y from "yjs";
import { Store } from "../src/server/store.js";

export interface AckItem { doc: string; client: number; clock: number; len: number; del?: boolean }
export interface VerifyResult { docs: number; acked_items: number; acked_clients: number; missing: number; missing_list: AckItem[] }

/** Pure part: given merged state of one document, which acknowledged items are absent? */
export function findMissing(merged: Uint8Array | null, items: AckItem[]): AckItem[] {
  const sv = merged ? Y.decodeStateVector(Y.encodeStateVectorFromUpdate(merged)) : new Map<number, number>();
  const ds = merged ? Y.decodeUpdate(merged).ds.clients : new Map<number, Array<{ clock: number; len: number }>>();
  const missing: AckItem[] = [];
  for (const it of items) {
    if (it.del) {
      const ranges = ds.get(it.client) ?? [];
      const covered = ranges.some((r) => r.clock <= it.clock && it.clock + it.len <= r.clock + r.len);
      if (!covered) missing.push(it);
    } else if ((sv.get(it.client) ?? 0) < it.clock + it.len) missing.push(it);
  }
  return missing;
}

export function mergedState(state: Uint8Array | null, updates: Uint8Array[]): Uint8Array | null {
  const parts = state ? [state, ...updates] : updates;
  return parts.length ? Y.mergeUpdates(parts) : null;
}

export async function verify(store: Store, items: AckItem[]): Promise<VerifyResult> {
  const byDoc = new Map<string, AckItem[]>();
  for (const it of items) (byDoc.get(it.doc) ?? byDoc.set(it.doc, []).get(it.doc)!).push(it);
  const missing: AckItem[] = [];
  for (const [doc, its] of byDoc) {
    const { state, updates } = await store.loadDoc(doc);
    missing.push(...findMissing(mergedState(state, updates), its));
  }
  return {
    docs: byDoc.size,
    acked_items: items.length,
    acked_clients: new Set(items.map((i) => `${i.doc}/${i.client}`)).size,
    missing: missing.length,
    missing_list: missing.slice(0, 20),
  };
}

export function parseAcks(text: string): AckItem[] {
  const items: AckItem[] = [];
  for (const line of text.split("\n")) {
    // k6 writes the console.log text inside msg="..." with escaped quotes; pull the JSON object out.
    const k6 = /ACKED (\{[^}]*\})/.exec(line);
    const json = k6 ? k6[1].replace(/\\"/g, '"') : line.trim();
    if (!json.startsWith("{")) continue;
    let o: Record<string, unknown>;
    try { o = JSON.parse(json); } catch { continue; }
    if (typeof o.c === "number" && typeof o.d === "string" && typeof o.n === "number") {
      items.push({ doc: o.d, client: o.c, clock: 0, len: o.n }); // everything up to clock n was acknowledged
    } else if (typeof o.doc === "string" && typeof o.client === "number") {
      items.push({ doc: o.doc, client: o.client, clock: Number(o.clock), len: Number(o.len), del: o.del === true });
    }
  }
  return items;
}

const arg = (n: string) => { const i = process.argv.indexOf(n); return i > 0 ? process.argv[i + 1] : undefined; };
if (process.argv[1]?.endsWith("verify.ts")) {
  const file = arg("--acks");
  if (!file) { console.error("usage: tsx scripts/verify.ts --acks <file> [--out result.json]"); process.exit(2); }
  const store = new Store(process.env.DATABASE_URL ?? "", { max: 2, queryTimeoutMs: 30_000 });
  const result = await verify(store, parseAcks(fs.readFileSync(file, "utf8")));
  await store.close();
  const out = arg("--out");
  if (out) fs.writeFileSync(out, JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
  process.exit(result.missing === 0 ? 0 : 1);
}
