// Minimal Yjs update encoder/decoder for the k6 script (SPEC 9.2).
//
// k6 runs JavaScript in goja and cannot sensibly load Yjs/lib0, so the load generator writes the
// bytes of a Yjs v1 update by hand. tests/unit/yjs-lite.test.ts pins it byte for byte to Yjs 13.6.33
// (1,000 random cases), so a Yjs upgrade that changes the format fails a test instead of silently
// producing garbage load. Plain ES module without imports: k6 and Node both load it.

// varuint: 7 bits per byte, low bits first, high bit = "more follows" (lib0 / Yjs format)
const vu = (a, n) => { while (n > 127) { a.push(128 | (n % 128)); n = Math.floor(n / 128); } a.push(n); };

/**
 * Update that appends `str` (ASCII only) to the root Y.Text `root`, written by a single client.
 * clock = this item's clock; prevEndClock = clock of the client's previous char, -1 for its first item.
 * The item says "I was inserted right after my own previous char", exactly what ytext.insert(length, str) does.
 */
export function encText(client, clock, str, prevEndClock, root) {
  const a = [];
  vu(a, 1); vu(a, 1); vu(a, client); vu(a, clock); // 1 client, 1 struct, which client, first clock
  if (prevEndClock < 0) {
    a.push(4); // ContentString, no origin: parent info follows
    vu(a, 1); vu(a, root.length); for (let i = 0; i < root.length; i++) a.push(root.charCodeAt(i)); // parent = root key
  } else {
    a.push(4 | 128); // ContentString + has-origin
    vu(a, client); vu(a, prevEndClock);
  }
  vu(a, str.length);
  for (let i = 0; i < str.length; i++) a.push(str.charCodeAt(i));
  vu(a, 0); // empty delete set
  return Uint8Array.from(a);
}

/** All content strings in a v1 update (any number of clients and structs). Throws on anything unknown. */
export function decodeUpdateStrings(bytes) {
  let p = 0;
  const rd = () => { let n = 0, m = 1; for (;;) { const b = bytes[p++]; if (b === undefined) throw new Error("eof"); n += (b & 127) * m; if (b < 128) return n; m *= 128; } };
  const str = () => { const n = rd(); let s = ""; for (let i = 0; i < n; i++) s += String.fromCharCode(bytes[p++]); return s; };
  const out = [];
  const clients = rd();
  for (let c = 0; c < clients; c++) {
    const structs = rd();
    rd(); rd(); // client id, first clock
    for (let s = 0; s < structs; s++) {
      const info = bytes[p++];
      const ref = info & 31;
      if (ref === 0 || ref === 10) { rd(); continue; } // GC / Skip: a length
      if (info & 128) { rd(); rd(); } // origin
      if (info & 64) { rd(); rd(); } // right origin
      if ((info & 192) === 0) { // no origin at all: parent info
        if (rd() === 1) str(); else { rd(); rd(); } // root key string, or parent item id
      }
      if (info & 32) str(); // parent sub (map key)
      if (ref === 4) out.push(str());
      else if (ref === 1) rd(); // ContentDeleted: a length
      else throw new Error("unsupported content ref " + ref);
    }
  }
  return out;
}

/** Latency tokens "<13 digit ms>:<editor>;" found in a decoded update. */
export function tokensIn(strings) {
  const found = [];
  const re = /(\d{13}):(\d+);/g;
  for (const s of strings) { let m; re.lastIndex = 0; while ((m = re.exec(s)) !== null) found.push([Number(m[1]), Number(m[2])]); }
  return found;
}
