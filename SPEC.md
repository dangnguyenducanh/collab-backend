# collab-backend: SPEC

The contract the build follows. An engineer should be able to build the project from this file alone.
Everything here was checked on the build host on 2026-12-10 unless marked "verify in step N".

Contents: 1 Goal and story · 2 Decisions · 3 Architecture · 4 Wire protocol · 5 Server behaviour · 6 Client provider · 7 Data and workloads · 8 Observability · 9 Load-test method · 10 Failure tests · 11 Optimizations · 12 Headline-claim measurement plan · 13 Experiments, table, plot · 14 Repo layout · 15 Runtime, ports, resources · 16 Milestones and acceptance checks · 17 Risks · 18 References · 19 Build steps

---

## 1. Goal and interview story

**Goal.** A backend for real-time collaborative text editing that I can explain line by line and that comes with numbers: how many concurrent editors it carries at what latency, how it scales from 1 to 2 to 4 gateway nodes, and what happens to acknowledged edits when a gateway is killed, Redis restarts or Postgres is cut off.

**Headline claim** (numbers stay open until measured, see section 12): a real-time collaborative editor backend (Yjs CRDT sync over WebSockets, Redis pub/sub fan-out, Postgres snapshots) load-tested with k6 to N concurrent editors across D documents at p99 sync latency X ms, run on K gateway nodes with no lost edits when a node is killed mid-session ("scaled" only if capacity grows at least 1.3x per doubling).

**The story I tell in an interview (about two minutes).**
1. Text editing by many people at once needs a merge rule that never loses an edit and converges regardless of message order. I use a CRDT (Yjs, algorithm YATA) instead of writing operational transform, because the merge rule is a library-proven property and my job is the system around it.
2. A gateway is a Node process. It keeps a `Y.Doc` per active document in memory, speaks the Yjs sync protocol to browsers over a WebSocket, and is otherwise stateless: everything it knows can be rebuilt from Postgres (snapshot + append-only update log).
3. Clients of one document can sit on different gateways. Gateways publish each update on a Redis channel per document, and every gateway holding that document subscribes. Redis is only a fan-out bus, never the source of truth: if it drops messages, a gateway re-reads Postgres and diffs.
4. "Acknowledged" has one precise meaning: the update is committed in Postgres. The client keeps every unacknowledged update and resends it after a reconnect. CRDT updates are idempotent, so at-least-once delivery is safe. That is why a killed gateway cannot lose an acknowledged edit, and I check it mechanically: every acknowledged update id against the final document state.
5. Postgres writes are group-committed (one in-flight batch, everything that arrived meanwhile goes into the next one), compaction folds the log into a snapshot under a Postgres advisory lock so a concurrent append cannot be deleted by mistake, and I measure it all end to end with k6 (edit sent on client A, applied on client B) with the load generator's own CPU reported.
6. What did not work, with numbers, goes into the README: for example compression on 30-byte messages, or the host-bound limit of a 3-core box.

## 2. Decisions (each with its reason)

| # | Decision | Reason / alternatives rejected |
|---|----------|-------------------------------|
| D1 | **TypeScript on Node 22** (`~/.nvm/versions/node/v22.22.1`, image `node:22-slim`) for gateway, clients and test tools | Yjs and y-protocols are JavaScript: a Go gateway would need a Yjs port (Yrs bindings) and the browser editor needs the same JS anyway. One language for server, client, tests. Go rejected for that reason. |
| D2 | **Yjs 13.6.33 + y-protocols 1.0.7 + lib0 0.2.120** for CRDT, sync and awareness | Reference implementation, YATA, binary update format v1, state vectors. Not re-implemented: the project is the system around it. |
| D3 | **Raw `ws` 8.23.2** WebSocket server (no Socket.IO, no y-websocket) | y-websocket is a single-node reference server. Writing the gateway myself on `ws` + y-protocols is what makes every line explainable. Pure-JS fallback is fine; `bufferutil`/`utf-8-validate` are optional dependencies for speed. |
| D4 | **Own acknowledgement protocol** (message types ACK=2, EDIT=3) on top of the y-protocols framing | y-protocols has no acks, so "no acknowledged edit lost" would be unmeasurable. Types 0 and 1 stay compatible with y-websocket framing; unknown types are ignored. |
| D5 | **Redis 7.4 pub/sub**, one channel per document (`collab:doc:<id>`), ioredis 5.11.1 | Chosen up front. Simple, fast, loses messages on outage, so Postgres catch-up is part of the design. Redis Streams (as in y-redis) rejected: durable log is already Postgres. Sharded pub/sub is for Redis Cluster; this is a single instance. |
| D6 | **Postgres 17**: `doc_updates` append-only log + `doc_snapshots`, `pg` 8.23.1, one PL/pgSQL function for append | Chosen up front. Group-committed append in one round trip; snapshot compaction in one transaction. |
| D7 | **HAProxy 3.0 (`haproxy:3.0-alpine`)** as the load balancer, not nginx | Active health checks with `on-marked-down shutdown-sessions` (fast failover on kill), runtime DNS (`resolvers docker` + `server-template`) so `docker compose up --scale gateway=N` works without regenerating config, and `balance uri` + `hash-type consistent` gives consistent hashing by document path for optimization O4. Config validated with `haproxy -c` on this host (section 15). nginx open source has only passive checks. |
| D8 | **No kind / Kubernetes**: N gateway containers behind HAProxy via `docker compose --scale gateway=N` | No Kubernetes on this shared host. Stated in the README. |
| D9 | **Gateway node = one container capped at 0.4 vCPU** (`cpu_period: 10000`, `cpu_quota: 4000`, cpuset 19-20), 512 MB | Only 3 cores exist. Without a per-node cap, 4 nodes on 2 cores cannot beat 2 nodes and the scaling experiment would be meaningless. A 10 ms CFS period bounds throttle stalls to at most 6 ms. 1, 2, 4 nodes then use 0.4, 0.8, 1.6 cores. The cap is a knob (`GW_CPU_QUOTA_US`); if calibration shows the load generator or infrastructure saturates first, lower it and record the change. All results are labelled single-host. |
| D10 | **k6 (`grafana/k6:1.4.0`) with `k6/websockets`**, hand-written minimal Yjs update encoder in the k6 script (section 9.2) | k6 cannot import Yjs in a sensible way (goja runtime, no npm bundle of lib0 worth the CPU). The encoder is byte-for-byte verified against Yjs 13.6.33 on this host (prototype, section 9.2) and a unit test pins it in CI. Real Yjs clients (Node) are used for correctness and failure tests, k6 for load. |
| D11 | **Failure tests use a Node harness with real Yjs clients**, not k6 | Needs the real provider (pending list, resend), per-update ids from Yjs, and `docker` control (kill, restart, network disconnect). The mechanical "no lost edits" audit runs on both (k6 writes acked clocks to its log, harness writes JSONL). |
| D12 | **JWT HS256 via `jose` 6.3.1**, dev token endpoint behind `AUTH_DEV_LOGIN=1` | JWT auth was a requirement. No password database: a documented lab shortcut; document access control (owner/editor/viewer/link access) is real. |
| D13 | **Observability stack**: prom-client, `prom/prometheus:v3.5.0`, `grafana/grafana:12.1.0` with provisioned dashboard JSON, OpenTelemetry API/SDK with manual spans exported OTLP/HTTP to `jaegertracing/all-in-one:1.76.0` (profile `obs`), pino JSON logs | Orchestrator note: keep it light. Manual spans only, created only for edits that carry a `traceparent`, so the hot path pays nothing during load. Fallback if the Jaeger image cannot be pulled: file exporter writing `results/trace-edit.json` plus a text waterfall. |
| D14 | **Web editor**: CodeMirror 6 + `y-codemirror.next` 0.3.6 bundled with esbuild 0.28.2, served by the gateway | Gives cursors and presence for free through awareness. Smoke-tested bundling on this host (458 kB minified, one copy of Yjs). |
| D15 | **Tests: vitest 3.2.7**; integration tests start gateways in-process against the compose Postgres and Redis | Fast, several gateways in one process, no docker needed for the gateway itself. `npm audit` flags two dev-only vitest transitive packages (tinypool, @vitest/mocker); `npm audit --omit=dev` is clean; accepted, local test runner only. |
| D16 | **OpenTelemetry versions**: api 1.9.1, sdk-trace-base/node 2.12.0, resources 2.12.1, exporter-trace-otlp-http 0.300.0 | The newest exporter (0.302) wants api ≥1.10 while `resources` 2.x wants api <1.10; this combination installs cleanly (`package-lock.json`). |
| D17 | **Acknowledgement waits for Postgres, broadcast does not** | Fan-out latency is the product metric; durability is the safety metric. Broadcasting before commit is safe because a client only deletes an update after its ACK, and updates are idempotent (section 5.2). |
| D18 | **Every EDIT is persisted, even if the in-memory doc already has it** (no dedup by memory state) | The memory copy may have arrived via Redis from a gateway that then died before persisting. Acking such an update without writing it would lose an acknowledged edit. Duplicates cost log space only; compaction removes them. |
| D19 | **Load balancer health check is liveness only** (`/healthz`), never Postgres/Redis health | If the check followed Postgres, a partition would mark every gateway down and `shutdown-sessions` would drop all clients, the opposite of the intended behaviour. |
| D20 | **Host ports (127.0.0.1 only)**: 18741 HAProxy WS/HTTP, 18742 Postgres, 18743 Redis, 18744 Prometheus, 18745 Grafana, 18746 Jaeger UI, 18747 HAProxy stats | Free on this host at spec time (checked with `ss`); only bound to loopback. |
| D21 | **Documents**: UUID ids, plain Y.Text named `t` for the editor; the load generator also uses Y.Text `t` | One shared text per document keeps the model simple; Yjs types are not the interesting part. |
| D22 | **Python only for plots/tables** (`swecy` env: matplotlib 3.11, numpy), run with `PYTHONNOUSERSITE=1 $E/bin/python` | Already in the shared env; `scripts/requirements.txt` documents it. |
| D23 | **No LLM, no GPU** anywhere | Project rule. `CUDA_VISIBLE_DEVICES=""` is exported by scripts for hygiene. |

## 3. Architecture and components

```mermaid
flowchart LR
  subgraph clients
    B1[Browser / Node client A]
    B2[Browser / Node client B]
    K6[k6 editors]
  end
  LB[HAProxy<br/>round robin or consistent hash by /ws/docId]
  subgraph gateways[Gateway nodes, N = 1, 2, 4]
    G1[gateway 1<br/>Y.Doc per room]
    G2[gateway 2<br/>Y.Doc per room]
  end
  R[(Redis pub/sub<br/>collab:doc:id)]
  P[(Postgres<br/>doc_updates + doc_snapshots)]
  PR[Prometheus] --> GR[Grafana]
  B1 & B2 & K6 -->|WebSocket| LB --> G1 & G2
  G1 <-->|publish / subscribe| R
  G2 <-->|publish / subscribe| R
  G1 & G2 -->|group-committed append, load, compaction| P
  PR -.scrape /metrics.-> G1 & G2
  G1 & G2 -.OTLP traces.-> J[Jaeger]
```

Components (all in this repo):
- **Gateway** (`src/server/`): HTTP + WebSocket server. Parts: `auth` (JWT), `http` (REST + health + metrics + static web), `gateway` (upgrade, connection lifecycle, limits), `room` (Y.Doc, awareness, local connections, Redis subscription), `store` (Postgres: load, group-commit append, compaction), `bus` (Redis publisher/subscriber), `metrics`, `tracing`, `log`.
- **Protocol** (`src/protocol.ts`): message type constants and encode/decode helpers, shared by server, client and tests.
- **Client provider** (`src/client/provider.ts`): isomorphic (browser and Node, `WebSocket` implementation injected). Holds the pending-update list, reconnect with jittered backoff, awareness.
- **Web editor** (`src/web/`): CodeMirror 6 page: login by name (dev token), create/open document via `#<docId>`, online-user list, cursors, status (connected / syncing / N unsaved).
- **Load generator** (`loadtest/`): k6 script + minimal Yjs encoder/decoder + driver scripts.
- **Failure harness and verifier** (`scripts/failure/`, `scripts/verify.ts`): Node, real Yjs clients, docker control.
- **Deployment** (`compose.yaml`, `deploy/`): Postgres, Redis, HAProxy, N gateways, Prometheus, Grafana, Jaeger, k6.

## 4. Wire protocol

WebSocket endpoint: `ws://<host>/ws/<docId>`, `docId` is a UUID. Authentication: `Authorization: Bearer <jwt>` header (Node, k6) or `?token=<jwt>` query (browser; the gateway never logs the query string). Binary frames only; text frames are rejected (close 1003).

Every frame starts with `varUint messageType` (lib0 encoding):

| Type | Name | Direction | Payload |
|------|------|-----------|---------|
| 0 | SYNC | both | y-protocols sync message: `varUint sub` (0 = step1: `varUint8Array stateVector`; 1 = step2: `varUint8Array update`; 2 = update: `varUint8Array update`). Server sends step1 right after HELLO. |
| 1 | AWARENESS | both | `varUint8Array` awareness update (y-protocols: count, then per client `varUint clientID, varUint clock, varString json`; `null` state = offline). |
| 2 | ACK | server → client | `varUint seq`: the EDIT with this `seq` is committed in Postgres. Acks on one connection are sent in increasing `seq` order. |
| 3 | EDIT | client → server | `varUint seq, varString traceparent (empty if none), varUint8Array update`. `seq` is unique per provider instance, increasing. |
| 4 | HELLO | server → client | `varString gatewayId, varUint role (0 viewer, 1 editor), varUint serverTimeMs`. First frame after upgrade. |
| 5 | UPDATE_T | server → client | `varString traceparent, varUint8Array update`. Used instead of SYNC/update only for edits that carry a trace context. |

Rules:
- A SYNC step2/update from a client is accepted (applied, broadcast, persisted) but never acked; only EDIT is acked. Viewers may send step1 and awareness only; anything else closes the socket with 4403.
- Unknown message types are ignored (counted in a metric), so k6 or old clients stay compatible.
- Close codes: 1000 normal, 1001 going away (server shutdown, sent after the persist queue is flushed; clients reconnect), 1012 service restart, 1013 try again later (overload, Postgres unavailable while loading a room), 4401 unauthorized or token expired, 4403 forbidden, 4404 document not found, 4429 rate limit, 4400 protocol error.
- Limits: `maxPayload` 1 MiB; per-connection token bucket 200 msg/s, burst 400 (4429 on overflow); EDIT updates ≤ 1 MiB.
- Keep-alive: the server sends a WebSocket ping every 20 s and terminates connections that did not pong within 40 s.

**Redis envelope** (channel `collab:doc:<docId>`, binary, lib0): `varUint kind (0 update, 1 awareness), varString originGatewayId, float64 tRecvMs (origin receive time, performance.timeOrigin + performance.now()), varString traceparent, varUint8Array payload`. A gateway ignores envelopes with its own `originGatewayId`.

**REST** (JSON, same port):
- `GET /healthz` → 200 `{ok:true}` (liveness only, D19). `GET /readyz` → 200 if Postgres and Redis answered within the last 5 s, else 503. `GET /metrics` → Prometheus text.
- `POST /auth/dev-token` `{sub, name}` → `{token}` (only if `AUTH_DEV_LOGIN=1`; else 404). Token: HS256, `iss=collab-backend`, `aud=collab-ws`, claims `sub`, `name`, `exp` (default 1 h).
- `POST /docs` (Bearer) `{title, linkAccess: "none"|"view"|"edit"}` → 201 `{id, ...}`; creator becomes owner/editor. `GET /docs/:id` (member or link access) → metadata. `PUT /docs/:id/members/:userId` `{role: "editor"|"viewer"}` (owner only). `GET /docs/:id/text` → current text, built from Postgres only (used by tests and the verifier).
- Static: `/` serves `web/dist/` (index.html + bundle).
- Access rule for WebSocket: role = owner/member role if a member, else the `linkAccess` level, else 4403. Document missing → 4404.

## 5. Server behaviour (algorithms)

### 5.1 Room lifecycle
`Room` = `{docId, doc: Y.Doc, awareness, conns, ready, appendedSinceCompaction}`. First connection for a document creates the room:
1. **Subscribe first** to `collab:doc:<id>` and buffer incoming envelopes.
2. **Load** from Postgres: `doc_snapshots.state` (if any) then `doc_updates` rows with `seq > upto_seq`, applied with `Y.applyUpdate(doc, u, 'load')`. Subscribing before loading closes the gap in which an update could be published and missed; duplicates are harmless.
3. Drain the buffered envelopes, mark `ready`. Incoming frames from sockets that arrived earlier are queued until `ready`.
4. Last connection leaves → idle timer (`ROOM_IDLE_MS`, 30 s); on expiry compact if there are uncompacted rows, unsubscribe, `doc.destroy()`.
If Postgres fails during load, the room is discarded and the socket closes with 1013.

### 5.2 Write path (EDIT)
On EDIT `(seq, traceparent, update)` from connection C in room R:
1. Authorize (role editor), rate-limit, size-check.
2. `Y.applyUpdate(R.doc, update, C)`. The doc `update` handler (origin C) broadcasts the update to every other local connection (SYNC update frame, or UPDATE_T if traced) and publishes the envelope to Redis. A duplicate update that changes nothing emits no doc event; that is fine because persistence does not depend on the doc event (next step).
3. **Always** enqueue `(docId, update)` in the gateway's persist queue and record `ticket = ++enqueued` (D18).
4. When the group-commit loop has flushed up to `ticket` (`flushed >= ticket`), send `ACK seq` to C. Acks per connection are therefore in order.

Why this is safe: if the gateway dies after step 2 and before commit, the client has no ACK and resends the update on reconnect; peers may already have it, which Yjs ignores. If it dies after commit but before the ACK is sent, the resend creates a duplicate log row. At-least-once plus an idempotent merge gives exactly-once effect.

### 5.3 Group commit (persist queue)
- One flush loop, **one in-flight batch** at a time (keeps acks ordered). It takes up to `PERSIST_BATCH_MAX` (256) entries or 2 MiB, calls `SELECT append_updates($1::uuid[], $2::bytea[], $3::text)` (one round trip, implicit transaction). Everything arriving during the round trip forms the next batch: group commit emerges without a timer.
- Failure (error, timeout `PG_QUERY_TIMEOUT_MS` 5000, connection refused): keep the batch, retry with exponential backoff 100 ms → 2 s, jittered, metric `collab_persist_errors_total`. Retries are at-least-once (a lost response may mean the first attempt committed; the duplicate is harmless).
- Backpressure: if the queue exceeds `PERSIST_QUEUE_MAX` (20 000 entries or 64 MiB), the gateway `pause()`s reading from all sockets until the queue is under 50 %. TCP backpressure makes the clients' pending lists grow, which is the intended behaviour; the gateway's memory stays bounded.
- Postgres pool: `max 3` per gateway, `connectionTimeoutMillis 2000`, `keepAlive true`.
- Schema function (the whole point is one round trip and a lock that compaction respects):
```sql
CREATE FUNCTION append_updates(p_docs uuid[], p_updates bytea[], p_gw text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(d::text, 0))
    FROM (SELECT DISTINCT d FROM unnest(p_docs) AS d ORDER BY d) s;   -- sorted: no lock-order cycles
  INSERT INTO doc_updates(doc_id, update, gateway)
    SELECT d, u, p_gw FROM unnest(p_docs, p_updates) AS t(d, u);
END $$;
```

### 5.4 Cross-gateway fan-out
- Publishing: the doc `update` handler (origin = a local connection or a local load) publishes `kind=0` envelopes; updates whose origin is `'redis'` or `'catchup'` are never republished (no loops).
- Receiving: on envelope from another gateway, `Y.applyUpdate(doc, payload, 'redis')`; the same handler broadcasts to local connections. Yjs buffers updates whose dependencies have not arrived (pending structs), so reordering across publishers is safe.
- The subscriber connection is shared per gateway; `SUBSCRIBE`/`UNSUBSCRIBE` follow room open/close. Publisher uses `enableOfflineQueue: false` so a Redis outage fails fast (counted, never blocks the ack path: acks depend only on Postgres).
- **Catch-up after message loss.** ioredis `autoResubscribe`; on every subscriber `ready` after the first, each open room runs `catchUp()`: read snapshot + log from Postgres, `Y.applyUpdate(doc, state, 'catchup')`. Anything new is broadcast to local sockets by the same handler. Cost O(document) once per Redis reconnect per open room.

### 5.5 Compaction (snapshots)
Triggers: per room every `COMPACT_EVERY` (500) appended rows, and when a room closes. One compaction at a time per gateway.
```
BEGIN;
SET LOCAL lock_timeout = '2s';
SELECT pg_advisory_xact_lock(hashtextextended(:doc::text, 0));          -- exclusive: waits for in-flight appenders
(state, upto) = SELECT state, upto_seq FROM doc_snapshots WHERE doc_id = :doc;
rows = SELECT seq, update FROM doc_updates WHERE doc_id = :doc AND seq > upto ORDER BY seq;
IF no rows THEN ROLLBACK;
merged = Y.mergeUpdates([state?, ...rows.update])                      // pure function, no Y.Doc needed
UPSERT doc_snapshots(doc_id, upto_seq = max(rows.seq), state = merged, updated_at = now());
DELETE FROM doc_updates WHERE doc_id = :doc AND seq <= max(rows.seq);
COMMIT;
```
**Why the advisory locks.** `seq` is allocated before commit: transaction A may hold seq 10 uncommitted while B commits 11. A compactor that read max(seq)=11 and deleted `seq <= 11` would erase A's row when it later commits. Appenders hold the *shared* lock from before they allocate seq until commit; the compactor takes the *exclusive* lock, so it never runs while a row with a lower seq is uncommitted, and any later appender allocates a higher seq. A lock timeout just postpones the compaction. Held during the merge: appends to that one document wait for a few milliseconds (ceiling: very large documents; documented).
Readers use `seq > upto_seq`, so snapshot + remaining log is always the full state.

### 5.6 Awareness (presence, cursors)
- One `Awareness` per room, no local state. A client's awareness update is applied with origin = its connection, broadcast to the other local connections and published to Redis (`kind=1`). The set of awareness client ids per connection is tracked; when the socket closes, `removeAwarenessStates(awareness, ids, conn)` fires and the removal is broadcast and published.
- New connection: after step1, the server sends the current awareness states of the room (including remote ones it has applied).
- Gateway crash: peers' awareness entries for that gateway's clients expire after 30 s (y-protocols timeout; clients re-announce every 15 s, and reconnected clients re-announce immediately). Acceptance: no ghost user after 35 s.
- Awareness frames are dropped (not queued) for a socket whose `bufferedAmount` exceeds `WS_BUFFER_SOFT` (256 KiB); the socket is closed with 1013 above `WS_BUFFER_HARD` (4 MiB).

### 5.7 Auth and token expiry
JWT verified at upgrade (`jose.jwtVerify`, HS256, issuer, audience, `exp`). A timer closes the socket with 4401 at `exp`; the provider fetches a new token (callback) and reconnects. Secret from `JWT_SECRET` (compose `.env` generated by `scripts/make-env.sh`, never committed). Failures at upgrade answer HTTP 401/403/404 before the WebSocket handshake completes; the verbose reason goes to logs, not to the client.

### 5.8 Shutdown
SIGTERM: stop accepting upgrades, flush the persist queue (up to 10 s), close sockets with 1001, run no new compactions, exit 0. SIGKILL is the failure-test case.

### 5.9 Configuration (environment variables, all with defaults)
`PORT` 8080 · `GATEWAY_ID` (hostname) · `DATABASE_URL` · `REDIS_URL` · `JWT_SECRET` · `AUTH_DEV_LOGIN` 0 · `ROOM_IDLE_MS` 30000 · `COMPACT_EVERY` 500 · `PERSIST_BATCH_MAX` 256 · `PERSIST_QUEUE_MAX` 20000 · `PG_QUERY_TIMEOUT_MS` 5000 · `BATCH_MS` 0 (O1) · `WS_COMPRESSION` 0 (O2) · `OTEL_EXPORTER_OTLP_ENDPOINT` (unset = tracing off) · `LOG_LEVEL` info.

## 6. Client provider (`src/client/provider.ts`)

- Constructor: `{url, docId, tokenProvider, doc, awareness?, WebSocketImpl, onEvent}`. Status events: `connecting`, `syncing`, `synced`, `offline`, `acked(seq, update)`.
- Local edits: on `doc.on('update', (u, origin) => origin !== provider)` assign `seq`, store in `pending: Map<seq, Uint8Array>`, send EDIT if open.
- On ACK `seq`: delete `pending[seq]`, emit `acked(seq, update)` (the harness logs the Yjs ids inside `update`).
- On open: expect HELLO, then answer the server's step1 with step2 (`y-protocols.readSyncMessage`), send own step1, then **resend pending as one EDIT**: `merged = Y.mergeUpdates(pending in seq order)`, `pending = {newSeq: merged}`. Resending after every reconnect is what makes loss impossible.
- Reconnect: backoff 100 ms × 2^n capped at 5 s with full jitter (avoids a reconnect storm after a gateway dies). Close codes 4401 → refresh token then reconnect; 4403/4404 → stop and surface the error.
- The same file is used by the browser bundle, the integration tests and the failure harness.

## 7. Data and workloads

There is no external dataset: the workload is synthetic and generated by committed scripts. No licensing issue beyond dependency licences (all MIT/Apache-2.0/ISC/BSD: yjs, y-protocols, lib0, ws, ioredis, pg, jose, prom-client, pino, OpenTelemetry (Apache-2.0), CodeMirror (MIT), y-codemirror.next (MIT), esbuild (MIT); k6 is AGPL-3.0 and is only run as an unmodified container, never linked or redistributed; Redis 7.4 (RSALv2/SSPLv1) and HAProxy (GPL-2) run as unmodified official images and are not redistributed; Postgres licence is PostgreSQL).

Workload definitions (used by k6 and by the harness):
- **Editor model**: connect to document `doc(i)`, then every `1/EDIT_HZ` seconds (default 2 Hz, ±50 % jitter, open loop: send on a timer regardless of acks, so slow servers cannot throttle the offered load and hide latency, the coordinated-omission trap) append a token `"<13-digit unix ms>:<editorIdx>;"` (about 18 chars) to the shared `Y.Text`. Optional awareness update every 5 s (cursor).
- **Ladder A (editors per document grows)**: `D_A = 50` documents fixed, total editors step by step (editor `i` → document `i mod 50`). Models busy documents.
- **Ladder B (documents grow)**: `E_B = 5` editors per document fixed, documents grow (`doc = floor(i / 5)`). Models many small rooms.
- **Failure workload**: 40 Node clients on 8 documents (5 per doc), random inserts and deletes at random positions (8 ops/s per client), unique tokens.
- Seeding: documents are created through `POST /docs` by a seeding user with `linkAccess: "edit"`; k6 gets tokens from `/auth/dev-token` in `setup()` (one token per editor, 1 h expiry; loads ≤ 10 min).

## 8. Observability

**Metrics** (prom-client, `GET /metrics`, labels low-cardinality; no per-document labels):
- `collab_connections{role}` gauge; `collab_rooms` gauge; `collab_ws_closes_total{code}`.
- `collab_messages_total{dir="in|out",type}` and `collab_bytes_total{dir}` counters (rate gives messages/s).
- `collab_sync_latency_seconds{path="local|remote"}` histogram: **server-side** delay from the origin gateway receiving the EDIT until the update is written to a recipient socket (local: same gateway; remote: carried across Redis through `tRecvMs`; valid because all gateways share one host clock). Buckets 0.0005 … 1 s. This is the owner's "sync-latency histogram"; the client-observed end-to-end latency comes from k6.
- `collab_ack_seconds` histogram (EDIT received → ACK written), `collab_persist_batch_seconds`, `collab_persist_batch_size`, `collab_persist_queue_depth` gauge, `collab_persist_errors_total`, `collab_updates_persisted_total`, `collab_compactions_total{result}`, `collab_redis_publish_errors_total`, `collab_redis_state` gauge, `collab_catchups_total`, `collab_event_loop_lag_seconds` histogram (`perf_hooks.monitorEventLoopDelay`), default process metrics (CPU, RSS, heap, GC).

**Prometheus**: one instance, scrape every 2 s the gateway targets found through DNS (`dns_sd_configs` on `gateway`, type A, port 8080) so scaled replicas appear without config changes; retention 2 d.
**Grafana**: one instance, anonymous Viewer, datasource and dashboard provisioned from `deploy/grafana/` (`collab.json` committed). Panels: connections and rooms per gateway, messages/s in/out, server sync-latency p50/p95/p99 (local and remote), ack latency p99, persist queue depth and batch size, event-loop lag p99, CPU and RSS per gateway, Redis publish errors, close codes. Screenshot `results/grafana-dashboard.png` via headless Chrome (`playwright-core` driving `~/.cache/ms-playwright/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell`, path from env `CHROME_PATH`; Chrome 159 present on this host, verify in step 2). Fallback if it cannot render: matplotlib figure from Prometheus range queries, plus the dashboard JSON and a metrics dump.
**Structured logs**: pino JSON on stdout: `{time, level, msg, gw, doc, conn, user, code, reason, ms, trace_id}`; events: `conn_open`, `conn_close`, `room_open`, `room_close`, `compaction`, `persist_error`, `redis_state`, `catchup`. Never per-message logs; never tokens or document content.
**Tracing (one edit end to end)**: `scripts/trace-one-edit.ts` starts two real clients on different gateways, client A sends one EDIT with a `traceparent`. Spans: `client.edit` (root, A) → `gateway.edit` (decode+apply on gateway X; attributes doc, bytes) → `persist.wait` (attribute batch size) and `redis.publish` → `gateway.redis_receive` (gateway Y, child of the publish span through the envelope) → `gateway.fanout` → `client.apply` (client B, context from UPDATE_T). Export OTLP/HTTP to Jaeger (`results/trace-edit.png` screenshot of the Jaeger trace view, `results/trace-edit.json` from `GET /api/traces/<id>`). Sampling: spans only when a `traceparent` is present.

## 9. Load-test method (k6)

### 9.1 Structure
- `loadtest/k6/editors.js` (k6 script, runs in the `grafana/k6:1.4.0` container on the compose network, cpuset `21`, 3 GB) imports `loadtest/k6/yjs-lite.js` (encoder/decoder, section 9.2). Entry point is the LB (`haproxy:8080`).
- Executor: `per-vu-iterations`, one iteration per VU. **One VU hosts `EDITORS_PER_VU` (default 20) editors**, each its own `WebSocket` from `k6/websockets` (`binaryType = "arraybuffer"`), because a VU can hold many sockets on its event loop and k6 VUs are memory-heavy. Editor index `e = (vu-1) * EDITORS_PER_VU + j`.
- Ladder: `setup()` returns `startMs`. Step `s = floor(e / STEP_EDITORS)` starts at `startMs + s*STEP_S`; editor `e` connects at a random point inside the first `RAMP_S` seconds of its step (staggered, avoids a connect storm). Defaults `STEP_S = 45`, `RAMP_S = 10`, ≤ 12 steps (≤ 9 min). Measurement window of step `s` = `[startMs + s*STEP_S + RAMP_S + 5 s, startMs + (s+1)*STEP_S)` (30 s); samples outside it are discarded. Everything ends at `startMs + steps*STEP_S`: each editor closes its socket itself and logs `console.log("ACKED " + JSON.stringify({c: clientID, d: docId, n: ackedClockEnd}))`; k6 runs with `--log-output=file=results/raw/<run>/acked.log`. The step size `STEP_EDITORS` is chosen from calibration so that the knee falls between steps 4 and 10 (1 node ≈ 50, 2 nodes ≈ 100, 4 nodes ≈ 150 as first guesses).
- Frames from an editor: EDIT frames with the hand-made update; awareness every 5 s if `AWARENESS=1`. Received frames: type 0/sub 2 (update) → decode, see 9.3; type 2 (ACK) → ack latency; everything else counted only.
- Custom metrics (Trend/Counter, tagged `step`): `sync_latency_ms`, `ack_latency_ms`, `edits_sent`, `edits_acked`, `updates_rx`, `ws_errors`. For each step the script declares dummy thresholds on `metric{step:N}` so k6 reports the submetrics; `handleSummary` writes `results/raw/<run>/k6-summary.json` with `p(50), p(90), p(95), p(99), max, count` per step (`summaryTrendStats` set accordingly) and totals. No per-sample output files (they would be gigabytes).
- `LATENCY_SAMPLE_EVERY` (default 1): a receiver decodes every n-th update only; used when k6 itself is the bottleneck (goja decode cost). Always recorded in `run.json`.

### 9.2 Minimal Yjs encoder/decoder (verified)
The encoder produces exactly what Yjs 13.6.33 produces for `ytext.insert(ytext.length, str)` by a single client. Prototype run on this host: for clientID 1234567890, first insert `"1700000000000:7"` and second insert `"xyz"`, the hand-made bytes are **identical** to the `doc.on('update')` bytes (`0101d285d8cc0400040101740f313730…3a3700` and `0101d285d8cc040f84d285d8cc040e0378797a00`), and a fresh `Y.Doc` applies them to `1700000000000:7xyz`.
```js
const vu = (a, n) => { while (n > 127) { a.push(128 | (n & 127)); n = Math.floor(n / 128); } a.push(n); };
// ASCII-only content: the editor tokens are digits, ':' and ';'
function encText(client, clock, str, prevEndClock /* -1 for the first item */, root /* 't' */) {
  const a = []; vu(a, 1); vu(a, 1); vu(a, client); vu(a, clock);          // 1 client, 1 struct
  if (prevEndClock < 0) { a.push(4); vu(a, 1); vu(a, root.length); for (const ch of root) a.push(ch.charCodeAt(0)); }
  else { a.push(4 | 128); vu(a, client); vu(a, prevEndClock); }          // info: ContentString (+ has-origin), origin = own previous char
  vu(a, str.length); for (let i = 0; i < str.length; i++) a.push(str.charCodeAt(i));
  vu(a, 0);                                                              // empty delete set
  return Uint8Array.from(a);
}
```
Rules: `clock` of the next item = previous `clock + previous length`; `prevEndClock = clock - 1`. Client ids are random 32-bit values per editor. Decoder (`decodeUpdateStrings(bytes)`) walks `numClients, numStructs, client, clock`, then per struct reads `info`; ref `info & 31`: 0 = GC and 10 = Skip (varuint length), 4 = ContentString; has-origin bit 128 → 2 varuints; has-right-origin bit 64 → 2 varuints; neither origin → parent info varuint (1 = root key string) and key string; parent-sub bit 32 → string; content string = varuint byte length + ASCII bytes. It returns all content strings; the latency parser applies the regex `/(\d{13}):(\d+);/g` to each, so merged or batched updates (optimization O1, where several tokens may be concatenated) still yield one sample per token. Anything else throws and is counted as `decode_errors` (must be 0 in a valid run). Unit test `tests/unit/yjs-lite.test.ts` compares against Yjs for 1,000 random cases and for `Y.mergeUpdates` output.

### 9.3 Definitions
- **Sync latency (end to end)** = `Date.now()` at the receiving editor B when it decodes the token − the 13-digit timestamp inside the token written by editor A just before sending. Same host, same k6 process, same clock; resolution 1 ms (reported as such). Only updates written by *other* editors of the same document are sampled. Includes: A's send, HAProxy, gateway ingest, Redis hop (if cross-gateway), gateway egress, HAProxy, B's decode.
- **Ack latency** = ACK arrival − send time of the same `seq` (durable commit latency from the client's side).
- Per-step statistics come from the measurement window only.

### 9.4 Knee and sustained capacity
- Step p99 = p99 of `sync_latency_ms{step}` (requires ≥ 5,000 samples in the window).
- **Knee** = first step whose p99 > 200 ms. **Sustained editors** = editors at the last step before the knee whose p99 ≤ 200 ms and that is valid (9.5).
- If no step exceeds 200 ms the run is "generator- or ladder-limited": record the highest step, do not claim a knee.

### 9.5 Run validity (all must hold, else the run is kept in LOADTEST.md as invalid and re-run or explained)
1. k6 container CPU ≤ 85 % of its core (cgroup `cpu.stat`, 1 s samples) in the measurement windows counted; and `decode_errors = 0`.
2. All editors of the step connected (`ws_sessions` and open sockets), `ws_errors / editors ≤ 0.1 %`.
3. `edits_acked / edits_sent ≥ 99.9 %` for steps used as "sustained"; beyond the knee lower ratios are reported, not hidden.
4. The acknowledged-edit audit passes with **0 missing** in every run, including past the knee (section 9.6).
5. Host load average (1 min) recorded at start and end of the run and written next to every timing number.
6. The sum of measured CPU of all project containers (gateways + infra + k6) ≤ 2.7 cores; otherwise the run is flagged "CPU-oversubscribed" and the quota in D9 must be lowered.

### 9.6 Mechanical "no lost edits" audit (`scripts/verify.ts`)
Inputs: `acked.log` lines `{c, d, n}` (k6) or `acks.jsonl` records `{doc, client, clock, len}` (harness). For each document: read `doc_snapshots.state` + remaining `doc_updates` from Postgres, `Y.mergeUpdates`, `Y.encodeStateVectorFromUpdate` → `sv`. Pass iff for every acknowledged item `sv[client] ≥ clock + len` (state-vector entries count the contiguous prefix of a client's clock, so a hole fails the check). Output `{docs, acked_items, acked_clients, missing, missing_list(≤20)}` written next to the run results and summarised in LOADTEST.md. A negative control in the unit tests deletes one log row and asserts the verifier reports exactly one missing item.

### 9.7 Resource sampling (per run, `scripts/sample-cgroups.sh`)
Every 1 s read `/sys/fs/cgroup/system.slice/docker-<id>.scope/{cpu.stat,memory.current}` for every container of the project (readable by the build user, verified on this host) into `results/raw/<run>/cgroups.csv`; plus Prometheus range queries for gateway process CPU, RSS, messages/s, connections, event-loop lag, persist batch size (`scripts/collect-prom.ts`). Per-step aggregates in the results file: CPU of each container (% of one core and % of its quota for gateways), RSS, gateway msgs/s in and out, Redis msgs/s, Postgres commits/s.

## 10. Failure tests (`scripts/failure/run.ts <scenario> --gateways N --reps R`)
Harness: 40 real Yjs clients (the shared provider, `ws` package, tokens from dev-login) on 8 documents through HAProxy; each client does random inserts/deletes at random positions with unique tokens at 8 ops/s for 60 s; every `acked(seq, update)` event is appended to `results/raw/<run>/acks.jsonl` as the Yjs ids inside the update (`Y.decodeUpdate`). After the fault the harness keeps editing 20 s, then stops editing and waits for quiescence (all pending lists empty, max 30 s), then runs the verifier and a convergence check (every client's document text equals Postgres-derived text for its document).

Scenarios (docker control only on containers named `collab-backend-*`):
| Scenario | Fault at t = 20 s | Extra measurements |
|----------|-------------------|--------------------|
| `gateway-kill` | `docker kill` (SIGKILL) the gateway holding the most connections; after 15 s `docker compose start` a replacement (same service, scale restored) | time from socket close to HELLO+sync on a new gateway per affected client (p50/p95/max), longest ack stall of an update, HAProxy time to mark the server down |
| `redis-restart` | `docker restart collab-backend-redis-1` (about 2–4 s outage) | duration until all clients on different gateways converge after Redis is back; `collab_catchups_total` increments; acks never stalled by Redis |
| `pg-partition` | `docker network disconnect collab-backend_default <postgres>` for 10 s, then reconnect | ack stall duration, peak persist queue depth, no gateway crash/restart, no client disconnected by the gateway; new rooms during partition get 1013 and succeed on retry |
| `gateway-kill-hash` | as `gateway-kill` with `LB_MODE=hash` | consistent hashing moves only the dead node's documents (count documents whose gateway changed) |
Acceptance for every repetition: verifier `missing = 0`; all clients converge; unacknowledged-at-end count 0 after quiescence (everything was eventually acked); no gateway container other than the killed one exited. Repetitions: 5 per scenario and gateway count (N ∈ {2, 4} for kill). Results: `results/failure/<scenario>-g<N>.json` plus the timeline plot of connections per gateway and acked edits/s.

## 11. Optimizations (all behind flags so before/after is one env var)
| ID | Change | Flag | Expected effect and the honest risk |
|----|--------|------|-------------------------------------|
| O1 | **Batching**: per room outbox flushed every `BATCH_MS` (5, 10 or 20 ms); updates merged with `Y.mergeUpdates`; one frame per recipient and one Redis publish per tick; persist queue also merges same-document updates within a batch | `BATCH_MS` | Fewer syscalls and Redis messages → higher capacity; adds up to `BATCH_MS` of latency. May lose at low load. |
| O2 | **Compression**: `permessage-deflate` (`threshold 128`, level 1, `concurrencyLimit 4`) | `WS_COMPRESSION=1` | Messages are 30–100 bytes; expected to cost CPU and gain nothing. A "what didn't work" candidate; measured, not assumed. |
| O3 | **Per-room sharding by consistent hashing** at the LB: `balance uri` + `hash-type consistent` on `/ws/<docId>`, so all editors of a document share one gateway and cross-gateway Redis traffic for it disappears | `LB_MODE=hash` | Removes Redis hop for most documents; risk: uneven load for few hot documents (ladder A with 50 documents over 4 nodes). |
Decision rule: run each (and O1+O3) at fixed offered load = 80 % of the 2-node baseline knee, 3 repetitions, 4 min each; keep an optimization only if p99 improves (median) and ack p99 and error rates do not regress; combine the kept ones as the "final" configuration used for the headline ladders. Every decision (kept or dropped) with numbers goes in LOADTEST.md and the README.

## 12. Measurement plan for the headline claim

| Quantity | What it will be | How it is measured | Reword if it cannot be measured |
|-------------|-----------------|--------------------|-------------------------------|
| **N** concurrent editors | Sustained editors (9.4) of the **final configuration at 4 gateway nodes**, the highest valid ladder step with step p99 ≤ 200 ms; value = median of 3 independent ladder runs (min–max in README) | `results/capacity.csv` from k6 summaries (section 9); editors actually connected at that step | If k6 or the host saturates before the knee (validity rule 1 or 6): "sustained N editors (load-generator-limited, single 3-core host)". If even the smallest step breaks 200 ms: report the real small number and the threshold used. |
| **D** documents | Documents in that ladder step (ladder A: 50, ladder B: `N/5`); the headline uses the ladder that gave the larger N and names the editors per document | Ladder configuration of the run | none needed |
| **X** p99 sync latency (ms) | p99 of `sync_latency_ms` over the measurement window of that step, median of the 3 runs; p50 stated beside it; resolution 1 ms | k6 summary submetric; cross-checked against server-side `collab_sync_latency_seconds` | If the median of 3 is > 200 ms at every valid step, drop the "at p99 …" clause and quote the measured one. |
| **K** gateway nodes | The largest N for which the `gateway-kill` scenario passed **all 5 repetitions with 0 missing acknowledged updates**; expected 4 | `results/failure/gateway-kill-g<N>.json` | If a lost acknowledged edit is ever found, it is a bug to fix and re-run, not a wording issue; if it cannot be fixed, the "no lost edits" claim is removed and the loss reported. If scaling 1→2→4 nodes gives < 1.3× capacity per doubling, say "ran on K gateway nodes" without "scaled". |
Also in the README, never above the evidence: baseline named (round-robin LB, 0.4 vCPU nodes, single host, k6 on the same host), machine and load average stated.

## 13. Experiments, results table, key plot

| ID | Question | Factors | Reps × length | Output |
|----|----------|---------|---------------|--------|
| E0 | Is the harness valid? (calibration) | 1 and 4 nodes, tiny ladders, `GW_CPU_QUOTA_US` ∈ {4000, 3000, 2500}, `LATENCY_SAMPLE_EVERY` ∈ {1, 4} | 1 × 3 min each | chosen quota + sampling, noted in LOADTEST.md |
| E1 | Capacity, many editors per document | ladder A (50 docs), nodes ∈ {1, 2, 4}, baseline flags, rr LB | 3 × ≤ 9 min each (9 runs) | `results/capacity.csv`, `capacity_p99.png` |
| E2 | Capacity, many small documents | ladder B (5 editors/doc), nodes ∈ {1, 2, 4}, baseline | 3 × ≤ 9 min (9 runs) | same |
| E3 | Failure behaviour | scenarios of section 10, N ∈ {2, 4} | 5 × ~2.5 min each | `results/failure/*.json` |
| E4 | Optimizations | variants {baseline, O1-5ms, O1-10ms, O1-20ms, O2, O3, O1+O3}, 2 nodes, fixed load = 80 % of baseline knee | 3 × 4 min each | `results/opt/*.json`, `opt_p99.png` |
| E5 | Headline | final configuration, ladders A and B, nodes ∈ {1, 2, 4} | 3 × ≤ 9 min (18 runs; at least ladder A × 3 nodes) | updates `results/capacity.csv` rows with `config=final` |
| E6 | Compaction value | room load time vs log length {0, 1k, 10k, 50k rows}, with and without snapshot | 5 repeats each | `results/compaction.json` |
| E7 | Observability evidence | one 2-node ladder run with Prometheus/Grafana (and one traced edit) | 1 | dashboard PNG, trace PNG/JSON |
Order of runs inside a repetition set is interleaved (round-robin over factors, not all reps of one factor first), so host-load drift hits every factor equally. Rerun any run whose start load average is more than 2× the median of its set, and say so.

**Capacity table columns** (README, generated by `scripts/make-tables.py` from `results/capacity.csv`): `config | gateways | ladder | sustained editors (p99 ≤ 200 ms) | documents | sync p50 / p95 / p99 ms at that step | ack p99 ms | gateway msgs/s in+out | gateway CPU per node (% of 0.4 vCPU) | Postgres CPU % | Redis CPU % | k6 CPU % of its core | load average (start/end) | runs median [min–max] | valid`.
**Failure table columns**: `scenario | gateways | reps | acked updates | missing | unacked at end | reconnect p50/p95/max ms | longest ack stall ms | converge-after-fault ms`.
**Optimization table columns**: `variant | sync p50 / p99 ms | ack p99 ms | gateway CPU % | msgs/s out | Redis msgs/s | bytes/s out | Δp99 vs baseline | verdict`.
**Key plot** `results/capacity_p99.png` (`scripts/plot_capacity.py`): x = concurrent editors, y = step p99 sync latency (ms, log scale), one line per gateway count (1, 2, 4) = median of the runs with min–max band, horizontal line at 200 ms, knee markers, invalid points hollow; lower panel: gateway CPU per node (% of quota) versus editors. Secondary plots: `opt_p99.png` (bars with min–max), `failure_timeline.png` (connections per gateway and acked edits/s around the kill).

## 14. Repo layout
```
collab-backend/
  SPEC.md  PROGRESS.md  DESIGN.md  LOADTEST.md  README.md  LICENSE  .gitignore
  package.json  package-lock.json  tsconfig.json  vitest.config.ts  Dockerfile  compose.yaml  .env.example
  db/schema.sql                      # tables + append_updates()
  deploy/haproxy/{rr.cfg,hash.cfg}   # section 15
  deploy/prometheus/prometheus.yml
  deploy/grafana/{provisioning/...,dashboards/collab.json}
  src/protocol.ts
  src/server/{main,gateway,room,store,bus,auth,http,metrics,tracing,log,config,migrate}.ts
  src/client/provider.ts
  src/web/{index.html,main.ts}       # bundle -> web/dist (gitignored)
  loadtest/k6/{editors.js,yjs-lite.js}
  loadtest/README.md                 # how to run, env vars
  scripts/{up.sh,down.sh,make-env.sh,run-ladder.sh,sample-cgroups.sh,collect-prom.ts,verify.ts,
           trace-one-edit.ts,screenshot.ts,make-tables.py,plot_capacity.py,plot_opt.py,build-web.mjs}
  scripts/failure/{run.ts,scenarios.ts}
  tests/unit/*.test.ts   tests/integration/*.test.ts
  results/  (committed: capacity.csv, failure/*.json, opt/*.json, *.png, trace-edit.json, summary.md; raw/ is gitignored)
```
Documentation files: `DESIGN.md` (explain every component and every decision in my voice, grows with each step), `LOADTEST.md` (one entry per run: run id, date, git sha, config, k6 version, caps, load average, validity, per-step table, result file paths).

## 15. Runtime, ports, resource plan

**Compose** (`compose.yaml`, top-level `name: collab-backend`; always `docker compose -p collab-backend ...`). Services and limits (cores 19-21 only, ≤ 10 GB total):
| Service | Image | cpuset | CPU cap | Memory | Notes |
|---------|-------|--------|---------|--------|-------|
| `gateway` (scale N ∈ 1,2,4) | built from `Dockerfile` (`node:22-slim`, multi-stage, `npm ci`, `tsc`, esbuild web bundle, prod deps only) | `19,20` | `cpu_period 10000`, `cpu_quota 4000` (D9) | 512 MB, same swap limit, `--max-old-space-size=384` | no host port; `/metrics` scraped inside the network |
| `haproxy` | `haproxy:3.0-alpine` | `20,21` | none | 256 MB | `127.0.0.1:18741→8080`, stats `18747→8404`; `LB_MODE` rr/hash selects the config |
| `postgres` | `postgres:17-alpine` | `20,21` | none | 1536 MB | `127.0.0.1:18742`; `shared_buffers 256MB`, `max_connections 60`, `synchronous_commit on`, `fsync on`, named volume `collab-backend-pgdata`; `db/schema.sql` mounted as init script |
| `redis` | `redis:7.4-alpine` | `20,21` | none | 384 MB | `127.0.0.1:18743`; `--save "" --appendonly no --maxmemory 256mb --client-output-buffer-limit "pubsub 256mb 64mb 60"` |
| `prometheus` | `prom/prometheus:v3.5.0` | `21` | none | 768 MB | `127.0.0.1:18744` |
| `grafana` (profile `obs`) | `grafana/grafana:12.1.0` | `21` | none | 384 MB | `127.0.0.1:18745` |
| `jaeger` (profile `obs`) | `jaegertracing/all-in-one:1.76.0` | `21` | none | 512 MB | UI `127.0.0.1:18746`; OTLP 4318 inside the network |
| `k6` (profile `load`) | `grafana/k6:1.4.0` | `21` | none | 3072 MB | volume `./loadtest` read-only, `./results` writable |
Total memory limits ≈ 2.0 + 1.5 + 0.4 + 0.25 + 0.75 + 0.4 + 0.5 + 3.0 = 8.8 GB (Grafana/Jaeger run only in obs runs). Disk: Postgres data, Prometheus TSDB and raw results stay far below 15 GB; `results/raw` is gitignored. Node builds and tests use `taskset -c 19-21` and `-j3`. Jobs over 2 minutes: `setsid nohup ... > logs/<name>.log 2>&1 &` then poll; no job left running at the end of a step unless PROGRESS.md says so. The Postgres volume is on the root disk (97 % full): if calibration shows group-commit fsync p99 > 50 ms, run Postgres on `tmpfs` instead and state in the README that durability then covers process crashes (the tested faults), not host power loss.

**HAProxy** (`deploy/haproxy/rr.cfg`; `hash.cfg` differs in the two lines `balance uri` + `hash-type consistent`). Validated with `haproxy -c -f` (exit 0) on this host with `haproxy:3.0-alpine`:
```
global
  log stdout format raw local0
  maxconn 20000
defaults
  mode http
  log global
  option dontlognull
  timeout connect 3s
  timeout client 60s
  timeout server 60s
  timeout tunnel 1h          # established WebSockets
  timeout client-fin 5s
resolvers docker
  nameserver dns 127.0.0.11:53
  resolve_retries 3
  timeout resolve 1s
  timeout retry 1s
  hold valid 1s
frontend fe
  bind :8080
  default_backend gw
frontend stats
  bind :8404
  http-request use-service prometheus-exporter if { path /metrics }
  stats enable
  stats uri /stats
backend gw
  balance roundrobin            # hash.cfg: balance uri  +  hash-type consistent
  option httpchk
  http-check send meth GET uri /healthz
  http-check expect status 200
  default-server check inter 1s fall 2 rise 2 resolvers docker init-addr none on-marked-down shutdown-sessions
  server-template gw 1-4 gateway:8080
```
(Both variants, including the stats frontend, pass `haproxy -c` with `haproxy:3.0-alpine`; they are committed under `deploy/haproxy/`.) `balance uri` hashes the path only (the token in the query string does not scatter a document). Server ids from `server-template` are stable (1..4), which `hash-type consistent` uses for ring placement.

**Scripts**: `scripts/up.sh <N> <rr|hash> [obs]` (creates `.env` if missing, `docker compose -p collab-backend up -d --build --scale gateway=N`, waits for healthy), `scripts/run-ladder.sh <run-config>` (starts samplers, k6, collectors, verifier, appends the run to `results/capacity.csv`), `scripts/down.sh` (`docker compose -p collab-backend down -v --remove-orphans`, then removes images `collab-backend-*` and pulled images that only this project used). All scripts `export CUDA_VISIBLE_DEVICES=""`, use `PYTHONNOUSERSITE=1 ~/miniconda3/envs/swecy/bin/python` for Python, `~/.nvm/versions/node/v22.22.1/bin` for Node, never touch containers not prefixed `collab-backend-`.

## 16. Milestones and acceptance checks
Milestone numbers follow my original list; "IT" = integration test.

**M1 Single-node MVP.** Gateway with JWT auth, rooms, presence, persistence/reload, web editor, integration tests.
- A1 `npm run build && npm test` green on a clean checkout with Postgres and Redis from compose (`taskset -c 19-21`).
- A2 IT1 convergence: 5 real Yjs clients on one gateway apply 2,000 seeded random concurrent inserts/deletes; after quiescence all client texts are identical and equal `GET /docs/:id/text`.
- A3 IT2 persistence: close the gateway, start a new one on the same database, a fresh client receives the identical text (state rebuilt from Postgres only).
- A4 IT3 auth: missing/bad-signature/expired token → 401; no access → 403; unknown document → 404; viewer sending EDIT → close 4403; `linkAccess` view/edit honoured; token expiry closes with 4401.
- A5 IT4 presence: 3 clients see each other's names and cursors within 1 s; leaving removes the entry within 1 s.
- A6 IT5 ack semantics: while an exclusive `pg_advisory_lock` on the document key is held by the test, an EDIT is **broadcast** to peers within 100 ms but **not acked** for ≥ 500 ms; after release the ACK arrives and the row exists in `doc_updates`. (Proves ack-after-commit and broadcast-before-commit.)
- A7 Browser smoke: headless Chrome (`playwright-core`, `CHROME_PATH`) opens two pages on one document, typing in one appears in the other; skipped with a visible note if Chrome is missing.
- A8 Unit: protocol round trips; `yjs-lite` equals Yjs bytes (1,000 random cases); verifier negative control reports exactly one missing item.
- A9 DESIGN.md started (architecture, protocol, write path, why-ack-after-commit); PROGRESS.md updated.

**M2 Horizontal scaling.** Stateless gateways behind HAProxy, Redis fan-out, compaction.
- B1 IT6: clients on two or three in-process gateways see each other's edits (< 1 s), converge after 2,000 concurrent edits, share awareness.
- B2 IT7 compaction: after 1,200 appends with `COMPACT_EVERY=500` the log holds < 500 rows, snapshot `upto_seq` is set and the reloaded text is identical; stress: 20 compactions during 5,000 concurrent appends from 4 gateways, then the verifier reports 0 missing (the lock test).
- B3 IT8 Redis outage: `docker restart` Redis during editing on two gateways; all clients converge within 10 s of recovery, 0 missing.
- B4 Compose: `scripts/up.sh 2 rr` → through `127.0.0.1:18741` two clients of one document land on different gateways in ≥ 1 of 20 attempts (HELLO `gatewayId`); `scripts/up.sh 4 hash` → the same `docId` always lands on the same gateway (10 documents × 20 connections), documents spread over ≥ 3 of 4 gateways.
- B5 `docker inspect` shows cpuset `19,20`, quota 4000/10000 and the memory limit on every gateway container; `haproxy -c` passes on both configs.

**M3 Observability.**
- C1 Every metric of section 8 exists on `/metrics` (a test greps the names); Prometheus shows N gateway targets `up`; the Grafana dashboard `collab` is provisioned (`/api/dashboards/uid/collab` → 200) and its panels return data during a short load.
- C2 `results/grafana-dashboard.png` (non-blank; or fallback figure + dashboard JSON + metrics dump) and `results/trace-edit.json/png`: one trace of one edit with ≥ 6 spans across two different gateway ids.
- C3 Logs are JSON, parse with `jq`, contain the fields of section 8, and a test asserts the test JWT never appears in captured logs.

**M4 k6 load tests.**
- D1 `yjs-lite` unit test (A8) and a k6 smoke (20 editors, 60 s): `decode_errors = 0`, sync p99 reported, `edits_acked/edits_sent ≥ 99 %`, audit `missing = 0`.
- D2 E0 calibration finished: chosen CPU quota and sampling written to LOADTEST.md with k6 CPU % evidence.
- D3 E1 and E2 complete for 1, 2, 4 nodes × 3 repetitions; a knee (p99 > 200 ms at some step) observed for 1 and 2 nodes, or the run labelled ladder/generator-limited; `results/capacity.csv`, `capacity_p99.png`; one LOADTEST.md entry per run (including invalid ones).

**M5 Failure tests.**
- H1 For each scenario of section 10, N ∈ {2, 4} for kill and N = 2 for the others, 5 repetitions: verifier `missing = 0`, convergence true, nothing left unacked, no unexpected container exit.
- H2 `results/failure/*.json`, timeline plot, failure table; every number from those files.

**M6 Optimizations.**
- F1 E4 and E6 done; each optimization has a before/after row with 3 runs (median, min–max); the kept ones are combined into the final configuration; dropped ones are listed under "What didn't work" with numbers.
- F2 The final configuration passes the full unit/integration suite and the M5 kill test again.

**M7 README and delivery.**
- G1 README with six sections: introduction, overview (features, Mermaid architecture, method, capacity/failure/optimization tables, key plot, "What didn't work" with numbers), tech stack, getting started with generic commands (no absolute host paths), contributing, conclusion with limits (single host, 0.4 vCPU nodes, k6 on same host, 1 ms resolution, dev-login auth, no TLS) and licence.
- G2 Every README number appears in a file under `results/` written by a committed script and the README names the command.
- G3 The headline claim in the README is filled only with measured values or reworded per section 12.
- G4 `docker compose -p collab-backend down -v` run, own images removed, no process of this repo left running; PROGRESS.md final.

## 17. Risks and mitigations

| Risk | Likelihood / impact | Mitigation |
|------|--------------------|------------|
| Only 3 shared cores: k6, HAProxy, Postgres, Redis and gateways compete; 4 nodes cannot beat 2 | high / the scaling experiment looks flat | Per-node CPU cap (D9), validity rule 6, E0 calibration, `LATENCY_SAMPLE_EVERY`; report CPU of every component so a flat curve is explained, not hidden |
| k6 (goja) saturates before the gateways | high / invalid numbers | One VU = many editors, sampled decoding, dedicated core 21, validity rule 1; label generator-limited runs |
| Host load average 15–30 from other users distorts latency | high / noisy | Load average beside every number, interleaved repetitions, median and min–max, rerun outliers, never compare numbers from different times of day without saying so |
| Postgres fsync on a 97 %-full shared disk is slow | medium / ack latency high | Group commit; measure fsync in calibration; tmpfs fallback with the disclosed durability scope |
| Compaction race deletes an uncommitted-lower-seq row | medium / lost edit | Shared/exclusive advisory locks (5.5) and the 5,000-append stress test (B2) |
| Redis loses messages / restarts | certain / divergence between gateways | Postgres catch-up on resubscribe (5.4), IT8 and scenario `redis-restart` |
| Acked-but-not-durable bug through memory dedup | medium / worst failure | D18 (always persist), IT5 and the audit in every run |
| Reconnect storm after a gateway dies | medium / latency spike | Jittered backoff (section 6), HAProxy health `inter 1s fall 2`, reconnect times measured |
| `pg` array of `Buffer` for `bytea[]` mis-serialised | low / persist failure | verify in step 1 with a round-trip test (`bytea[]` equality); fallback: multi-row `INSERT ... VALUES` or `COPY` |
| HAProxy `shutdown-sessions` + liveness-only check semantics differ from expectation | low / failover slow | Test B4 and scenario `gateway-kill` measure the down-detection time; tune `inter/fall` |
| Chrome 159 vs playwright-core 1.65 protocol mismatch | low / no screenshot | Fallback figures from Prometheus data (matplotlib), documented |
| Docker network disconnect leaves TCP half-open for minutes | medium / slow recovery | `PG_QUERY_TIMEOUT_MS` 5 s, `connectionTimeoutMillis` 2 s, pool `keepAlive`; measured in `pg-partition` |
| Memory growth of Y.Docs during long runs (documents grow with every token) | medium / OOM at 512 MB | `gc: true`, runs ≤ 10 min, RSS sampled, memory limit visible in results |
| Token/JWT handling mistakes (leaked in logs or URLs) | medium / security | Query string never logged, test C3, dev login off by default outside compose |
| Third-party code or text copied | low | Own design; Yjs/ws/etc. only as declared dependencies |

## 18. References
- Nicolaescu, Jahns, Derntl, Klamma: "Near Real-Time Peer-to-Peer Shared Editing on Extensible Data Types", GROUP 2016 (YATA, the algorithm behind Yjs); Yjs docs and `INTERNALS.md`: https://github.com/yjs/yjs
- y-protocols `PROTOCOL.md` (sync step1/step2/update, awareness format, 30 s timeout / 15 s refresh): https://github.com/yjs/y-protocols
- Shapiro, Preguiça, Baquero, Zawirski: "Conflict-free Replicated Data Types", SSS 2011 (convergence by commutative, idempotent merge).
- y-redis (Redis-stream based scalable Yjs backend), prior art for the same problem: https://github.com/yjs/y-redis
- PostgreSQL docs: advisory locks (`pg_advisory_xact_lock`, `_shared`), `unnest`, group commit / `synchronous_commit`.
- Redis docs: Pub/Sub (at-most-once delivery), `client-output-buffer-limit`.
- HAProxy docs: `balance uri`, `hash-type consistent`, `server-template`, `resolvers`, `on-marked-down shutdown-sessions`, `timeout tunnel`.
- Karger et al., "Consistent Hashing and Random Trees", STOC 1997.
- k6 docs: `k6/websockets`, metrics reference (`ws_*`), `--log-output`, `summaryTrendStats`, thresholds on tagged submetrics.
- Gil Tene, "How NOT to measure latency" (coordinated omission): why editors send on a timer.
- OpenTelemetry JS docs (manual spans, W3C `traceparent`); Prometheus histogram best practices.

## 19. Build steps
Four sequential steps. Each ends with `git commit` (Conventional Commits, no trailers), PROGRESS.md updated (Decisions, status), and no leftover background job unless PROGRESS.md says so.

### Step 1: Core system and horizontal scaling (M1 + M2)
- **Goal.** A correct, tested collaborative backend: `src/protocol.ts`, `src/client/provider.ts`, the gateway (auth, REST, rooms, awareness, group-commit store, Redis bus, catch-up, compaction), `db/schema.sql`, the web editor, `Dockerfile`, `compose.yaml` with HAProxy configs and `scripts/up.sh|down.sh`, the verifier, the tests, DESIGN.md.
- **Order.** schema + store + protocol → single gateway + provider + IT1–IT5 → web editor + browser smoke → bus + catch-up + IT6/IT8 → compaction + IT7 → Dockerfile/compose/HAProxy + B4/B5. Verify the `bytea[]` round trip and `haproxy -c` (with the stats frontend) first.
- **Acceptance.** All of A1–A9 and B1–B5. `npm test` green with at most 3 cores used.

### Step 2: Observability, k6 harness, baseline capacity (M3 + M4)
- **Goal.** Metrics, Prometheus, Grafana dashboard, tracing of one edit, structured logs; `loadtest/k6/*`, samplers, collectors, `scripts/run-ladder.sh`, calibration, baseline capacity ladders A and B for 1, 2, 4 nodes with 3 repetitions, LOADTEST.md, `capacity_p99.png`.
- **Acceptance.** C1–C3 and D1–D3. Every run of E0–E2 has a LOADTEST.md entry (invalid ones too), the audit shows 0 missing in every run, and `results/capacity.csv` regenerates the plot with one command.

### Step 3: Failure tests and optimizations (M5 + M6)
- **Goal.** The harness and four scenarios (5 repetitions each, N ∈ {2, 4} for kill), failure table and timeline plot; optimization flags (`BATCH_MS`, `WS_COMPRESSION`, `LB_MODE=hash`), E4 and E6, the decision for the final configuration.
- **Acceptance.** H1–H2 of M5 and F1–F2 of M6; every kept/dropped optimization has numbers; the final configuration still passes the test suite.

### Step 4: Headline runs, README, teardown (M7)
- **Goal.** E5 headline ladders with the final configuration (3 repetitions, 1/2/4 nodes, ladder A at minimum), re-run of the 4-node kill test on the final configuration, `scripts/make-tables.py` producing `results/summary.md`, final plots, README (introduction, overview with results and Mermaid architecture, key plot, method, "What didn't work", tech stack, reproduce, contributing, conclusion; headline claim with measured values or rewording per section 12), final PROGRESS.md, `docker compose -p collab-backend down -v`, own images removed, no process left.
- **Acceptance.** G1–G4; fresh-clone reproduce commands in the README were run once end to end for a short smoke (`scripts/up.sh 2 rr` → `npm test` → one 60 s k6 smoke → `scripts/down.sh`).
