import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type http from "node:http";
import path from "node:path";
import { verifyToken, signToken, type Principal } from "./auth.js";
import type { Gateway } from "./gateway.js";
import { UUID_RE, type Role } from "./store.js";

const MAX_BODY = 64 << 10;
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".map": "application/json", ".svg": "image/svg+xml",
};

class HttpError extends Error { constructor(readonly status: number, msg: string) { super(msg); } }

const send = (res: http.ServerResponse, status: number, body: unknown, type = "application/json") => {
  const data = typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body);
  res.writeHead(status, { "content-type": type, "x-content-type-options": "nosniff", "cache-control": "no-store" });
  res.end(data);
};

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const c of req) {
    n += (c as Buffer).length;
    if (n > MAX_BODY) throw new HttpError(413, "body too large");
    chunks.push(c as Buffer);
  }
  if (!n) return {};
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error();
    return v as Record<string, unknown>;
  } catch { throw new HttpError(400, "invalid JSON"); }
}

export function makeHttpHandler(gw: Gateway) {
  const { cfg, store } = gw;

  async function auth(req: http.IncomingMessage): Promise<Principal> {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
    if (!m) throw new HttpError(401, "unauthorized");
    try { return await verifyToken(cfg.jwtSecret, m[1]); } catch { throw new HttpError(401, "unauthorized"); }
  }
  /** Authenticated user's role on a document, or an HttpError (404 missing, 403 no access). */
  async function need(req: http.IncomingMessage, docId: string): Promise<{ who: Principal; role: Role }> {
    const who = await auth(req);
    if (!UUID_RE.test(docId)) throw new HttpError(404, "not found");
    const a = await store.access(docId, who.sub);
    if (a === "missing") throw new HttpError(404, "not found");
    if (a === "forbidden") throw new HttpError(403, "forbidden");
    return { who, role: a };
  }

  async function route(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url ?? "/", "http://x");
    const p = url.pathname;
    const method = req.method ?? "GET";

    if (method === "GET" && p === "/healthz") return send(res, 200, { ok: true }); // liveness only (D19)
    if (method === "GET" && p === "/readyz") {
      const timeout = <T>(pr: Promise<T>) => Promise.race([pr, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 1000))]);
      const [pg, redis] = await Promise.all([
        timeout(store.ping()).then(() => true, () => false),
        timeout(gw.bus.ping()).then((x) => x, () => false),
      ]);
      return send(res, pg && redis ? 200 : 503, { postgres: pg, redis });
    }
    if (method === "GET" && p === "/metrics") return send(res, 200, await gw.metrics.registry.metrics(), gw.metrics.registry.contentType);

    if (method === "POST" && p === "/auth/dev-token") {
      if (!cfg.authDevLogin) throw new HttpError(404, "not found");
      const b = await readJson(req);
      const sub = typeof b.sub === "string" ? b.sub : "";
      const name = typeof b.name === "string" && b.name ? b.name.slice(0, 64) : sub;
      if (!/^[A-Za-z0-9_.@-]{1,64}$/.test(sub)) throw new HttpError(400, "sub must be 1-64 chars of A-Za-z0-9_.@-");
      return send(res, 200, { token: await signToken(cfg.jwtSecret, sub, name) });
    }

    if (method === "POST" && p === "/docs") {
      const who = await auth(req);
      const b = await readJson(req);
      const title = typeof b.title === "string" ? b.title.slice(0, 200) : "Untitled";
      const linkAccess = b.linkAccess ?? "none";
      if (linkAccess !== "none" && linkAccess !== "view" && linkAccess !== "edit") throw new HttpError(400, "linkAccess");
      return send(res, 201, await store.createDoc(randomUUID(), title, who.sub, linkAccess));
    }

    let m = /^\/docs\/([^/]+)$/.exec(p);
    if (method === "GET" && m) {
      const { role } = await need(req, m[1].toLowerCase());
      return send(res, 200, { ...(await store.getDoc(m[1].toLowerCase())), role });
    }
    m = /^\/docs\/([^/]+)\/text$/.exec(p);
    if (method === "GET" && m) {
      await need(req, m[1].toLowerCase());
      return send(res, 200, { text: await store.text(m[1].toLowerCase()) });
    }
    m = /^\/docs\/([^/]+)\/members\/([^/]+)$/.exec(p);
    if (method === "PUT" && m) {
      const id = m[1].toLowerCase();
      const { who } = await need(req, id);
      const doc = await store.getDoc(id);
      if (doc?.owner !== who.sub) throw new HttpError(403, "owner only");
      const b = await readJson(req);
      if (b.role !== "editor" && b.role !== "viewer") throw new HttpError(400, "role");
      const userId = decodeURIComponent(m[2]);
      if (!/^[A-Za-z0-9_.@-]{1,64}$/.test(userId)) throw new HttpError(400, "user id");
      await store.setMember(id, userId, b.role);
      return send(res, 200, { ok: true });
    }

    if (method === "GET") return serveStatic(p, res);
    throw new HttpError(404, "not found");
  }

  async function serveStatic(p: string, res: http.ServerResponse) {
    const name = p === "/" ? "index.html" : p.slice(1);
    if (!/^[A-Za-z0-9_.-]+$/.test(name) || name.startsWith(".")) throw new HttpError(404, "not found");
    try {
      const data = await fs.readFile(path.join(cfg.webDir, name));
      res.writeHead(200, { "content-type": TYPES[path.extname(name)] ?? "application/octet-stream", "x-content-type-options": "nosniff", "cache-control": "no-cache" });
      res.end(data);
    } catch { throw new HttpError(404, "not found"); }
  }

  return (req: http.IncomingMessage, res: http.ServerResponse) => {
    route(req, res).catch((e) => {
      if (e instanceof HttpError) return send(res, e.status, { error: e.message });
      gw.log.error({ msg: "http_error", reason: (e as Error).message });
      if (!res.headersSent) send(res, 500, { error: "internal error" });
    });
  };
}
