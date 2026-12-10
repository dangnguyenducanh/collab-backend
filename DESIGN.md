# DESIGN

How the backend works and why it is built this way. Written for myself: every section is something I should be able to explain at a whiteboard. It grows with each build step; this version covers the core system, horizontal scaling, observability and the load-test method with the baseline capacity findings. Failure results and optimizations are added in later steps.

## 1. The problem and the shape of the answer

Several people type into one document at the same time. Edits must never be lost and every replica must end up with the same text, whatever order messages arrive in.

- **Merge rule: a CRDT (Yjs).** Yjs implements YATA: every character is an item with a unique id `(client, clock)` and a position defined relative to its neighbours at insertion time. Applying a set of updates gives the same document in any order and applying one twice changes nothing (commutative, associative, idempotent). I did not write the merge rule; my job is the system around it: transport, durability, fan-out, scaling.
- **A gateway is a Node process** holding one `Y.Doc` per active document. It is stateless in the sense that matters: everything it knows can be rebuilt from Postgres.
- **Postgres is the only source of truth**: an append-only log of updates plus one merged snapshot per document.
- **Redis is a fan-out bus only.** It is allowed to lose messages; Postgres is how a gateway repairs that.

```mermaid
flowchart LR
  C1[client A] & C2[client B] -->|WebSocket| LB[HAProxy]
  LB --> G1[gateway 1] & G2[gateway 2]
  G1 <-->|pub/sub per document| R[(Redis)]
  G2 <--> R
  G1 & G2 -->|group commit, load, compaction| P[(Postgres)]
```

## 2. Code map

| File | Role |
|------|------|
| `src/protocol.ts` | Frame types, encoders/decoders, close codes, Redis envelope. Shared by server, client and tests. |
| `src/server/gateway.ts` | HTTP server, WebSocket upgrade (auth + access check before the handshake completes), connection lifecycle, ping loop, backpressure, compaction queue, shutdown. |
| `src/server/room.ts` | One document on one gateway: the `Y.Doc`, awareness, local connections, Redis subscription, the write path, catch-up. |
| `src/server/conn.ts` | One socket: token bucket, slow-consumer limits, ack sending. |
| `src/server/store.ts` | All SQL. `Store` (load, append, compact, documents and access) and `Persister` (the group-commit queue). |
| `src/server/bus.ts` | Redis publisher and subscriber with my own resubscribe logic. |
| `src/server/auth.ts`, `http.ts`, `config.ts`, `log.ts`, `metrics.ts` | JWT, REST + static files, environment, JSON logs, Prometheus registry (one per gateway instance). |
| `src/client/provider.ts` | The client: pending list, resend after reconnect, jittered backoff. Same file in the browser bundle, the tests and (later) the failure harness. |
| `src/web/` | CodeMirror 6 page bound to the provider. |
| `db/schema.sql` | Tables and `append_updates()`. |
| `scripts/verify.ts` | The "no lost edits" audit. |
| `loadtest/k6/yjs-lite.js` | Hand-written Yjs update encoder/decoder for k6, pinned to Yjs by a unit test. |

## 3. Wire protocol

WebSocket `ws://host/ws/<docId>`, binary frames, each starting with a varuint message type (lib0 encoding, the same as y-protocols):

| Type | Name | Direction | Meaning |
|------|------|-----------|---------|
| 0 | SYNC | both | y-protocols sync: step1 = my state vector, step2 = the updates you miss, update = one update |
| 1 | AWARENESS | both | presence and cursor states |
| 2 | ACK | server to client | the EDIT with this `seq` is committed in Postgres |
| 3 | EDIT | client to server | `seq`, traceparent, update: an update that wants an acknowledgement |
| 4 | HELLO | server to client | gateway id, role, server time; always the first frame |
| 5 | UPDATE_T | server to client | an update that carries a trace context (step 2) |

Types 0 and 1 are compatible with y-websocket framing; unknown types are ignored, so old clients keep working. The token travels as `Authorization: Bearer` (Node, k6) or `?token=` (browsers cannot set headers); the gateway never logs the query string. A viewer may send step1 and awareness only; anything else closes the socket with 4403. A client that is a viewer never sends step2, for that reason.

Close codes I use: 1001 shutdown, 1013 try again (Postgres unavailable while loading a room, or a consumer too slow), 4400 protocol error, 4401 token expired, 4403 forbidden, 4404 document not found, 4429 rate limit.

## 4. The write path and what "acknowledged" means

An EDIT `(seq, update)` from connection C in room R:

1. Check role and size; token bucket (200 messages/s, burst 400).
2. `Y.applyUpdate(R.doc, update, C)`. Applying throws on a malformed update; then nothing is persisted or acknowledged and the socket closes with 4400. The Yjs `update` event fires, and my handler (a) sends the update to every other local socket and (b) publishes it to Redis.
3. **Always** enqueue `(docId, update)` for Postgres, even if the in-memory document already contained it.
4. When the batch containing it has committed, send `ACK seq` to C.

**ACK means committed in Postgres, nothing weaker.** The client keeps every update until it sees the ACK and resends all unacknowledged updates (merged into one) after every reconnect. Because Yjs updates are idempotent, at-least-once delivery has exactly-once effect. That is the whole argument for why a gateway that dies cannot lose an acknowledged edit:

- dies before commit: the client has no ACK, resends to another gateway;
- dies after commit, before the ACK is sent: the resend creates a duplicate row, which is harmless and removed by compaction.

**Broadcast does not wait for the commit** (the peer sees the edit in about a millisecond; durability is a separate, slightly later event). This is safe for the same reason: the sender keeps the update until the ACK. Integration test IT5 proves both halves: while the test holds an exclusive advisory lock on the document key, the peer receives the edit within 100 ms but the ACK does not come for 600 ms; after the lock is released the ACK arrives and the row is in `doc_updates`.

**Why every EDIT is persisted even when memory already has it.** Memory may hold the update only because another gateway published it over Redis and then crashed before committing it. If I skipped the write because "it is already applied", I could acknowledge an edit that exists nowhere durable. The cost is duplicate rows, nothing else.

SYNC step2/update frames (a client's catch-up on connect) are applied, broadcast and persisted but never acknowledged. An empty step2 (2 bytes, the normal case on connect) is not written.

## 5. Group commit

One flush loop, one batch in flight. It takes up to 256 entries or 2 MiB and calls `SELECT append_updates(uuid[], bytea[], text)`, one round trip, one implicit transaction. Whatever arrives during the round trip becomes the next batch, so batching grows with load without any timer. Acks leave in order because batches are strictly sequential.

- A failed attempt (error, 5 s query timeout, connection refused) keeps the same prefix in the queue and retries with jittered exponential backoff 100 ms to 2 s. Retries are at-least-once, which is fine (duplicates).
- Backpressure: above 20,000 queued updates or 64 MiB the gateway stops reading from all sockets until the queue is below half. TCP backpressure then makes the clients' pending lists grow, memory on the gateway stays bounded.
- `pg` serialises an array of `Buffer` as a `bytea[]`; a plain `Uint8Array` would be stringified, so the store converts explicitly (test IT0 round-trips awkward bytes).

On this host one commit takes p50 4.6 ms, p99 16.7 ms (`results/pg-commit-latency.json`, load average 37), so Postgres keeps a real named volume with `fsync on`; no tmpfs shortcut.

## 6. Rooms: lifecycle and loading

First connection for a document creates the room: (1) subscribe to the Redis channel first and buffer incoming envelopes, (2) load snapshot + log tail from Postgres, (3) apply the buffered envelopes, mark ready. Subscribing before reading closes the gap for updates that are published after the subscription, and the room's own state request (section 7, point 4) closes the gap for updates that were published before it and are not yet committed. Frames from sockets that arrive during loading are queued and processed in order afterwards. The last connection leaving starts a 30 s idle timer; on expiry the room compacts (if this gateway appended anything), unsubscribes and frees the `Y.Doc`. If Postgres fails during load, the room is discarded and its sockets close with 1013.

**Reading must be one statement.** Snapshot and log tail come from a single `SELECT ... UNION ALL ...`. One statement sees one MVCC snapshot; two separate reads could straddle a compaction commit and silently miss the rows that moved into the snapshot in between.

A connection is told the server's state vector (step1) after the room is ready and gets the current awareness states; the client answers with step2.

## 7. Fan-out across gateways

- Each update is published once on `collab:doc:<id>` with an envelope `(kind, origin gateway, receive time, traceparent, payload)`. A gateway ignores envelopes with its own id. Updates that came from Redis or from a catch-up are never published again (no loops).
- Yjs buffers updates whose dependencies have not arrived (pending structs), so reordering between publishers is safe.
- The publisher connection has no offline queue: during a Redis outage `PUBLISH` fails immediately, is counted, and never delays an acknowledgement (acks depend on Postgres only).

**Repairing what Redis loses.** Pub/sub is at-most-once. I handle three situations, all by reading Postgres:

1. *Subscriber reconnect.* On every `ready` after the first, the bus re-subscribes to all channels (its own bookkeeping, not ioredis auto-resubscribe) and only then each open room runs `catchUp()`: read snapshot + log, apply with origin `catchup` (broadcast to local sockets, not republished). A second catch-up runs 2 s later (`CATCHUP_RECHECK_MS`): an update that was published into the gap and lost, but committed only after the first read, would otherwise stay missing. Its commit latency (milliseconds) is far below the delay unless Postgres stalls; that residual risk is stated in the README limits.
2. *Publisher outage.* When a publish fails the room remembers it. When the publisher is connected again the room waits until everything it has queued is committed (`Persister.whenFlushed`) and then publishes a RESYNC envelope; peers answer with a catch-up. The wait matters: a peer reading Postgres before the commit would miss exactly the updates it needs.
3. *New room on a gateway.* Awareness (who is online, cursors) is never stored, so a freshly opened room publishes a PRESENCE_REQ and the gateways that hold sockets answer with the awareness states of their local clients.
4. *New room, updates published but not yet committed (found by the failure tests).* "Subscribe first, then load" is not enough, because I publish an update to Redis before it is committed (section 4). An update published just before the room subscribed and committed just after the room read Postgres is in neither: the room is born with a hole, and every later update of that author is held back as a pending struct. The gateway-kill test on 4 gateways found it: in 6 of 6 runs one or two rooms, opened by clients that reconnected after the kill, never saw most of the later edits of 3 to 4 authors (`results/failure/before-fix/`). Fix: after loading, a room publishes a STATE_REQ envelope with its state vector; every peer that has the room answers with `Y.encodeStateAsUpdate(doc, stateVector)`, published as an ordinary update. Redis delivers in publish order, so a peer has already applied everything published before the new room's SUBSCRIBE when it handles the request, and the request is sent after the SUBSCRIBE; the answer therefore contains every update the room could have missed. The answer always carries the delete set, so a delete-only update arrives too (IT10 tests both with the commit frozen by an advisory lock). Cost: one small publish per room open and per peer that has the room.

Integration test IT8 restarts the Redis container during editing on two gateways: every client converges and the verifier finds 0 missing acknowledged updates. Before I added the delayed second catch-up and RESYNC, IT8 failed about one run in four, which is how I found the gap described in point 1.

## 8. Compaction

A room asks for a compaction after every 500 **committed** rows (counting committed rows, not queued ones: a compaction can only fold what is already in Postgres) and when it closes. One compaction at a time per gateway; a request for a document that already has one waiting is refused and re-asked when the running one finishes.

```
BEGIN; SET LOCAL lock_timeout = '2s';
SELECT pg_advisory_xact_lock(hashtextextended(doc, 0));        -- exclusive
read snapshot + rows with seq > upto_seq
merged = Y.mergeUpdates([snapshot, ...rows])
UPSERT snapshot(upto_seq = max(rows.seq), state = merged); DELETE rows with seq <= max; COMMIT;
```

**Why the advisory locks.** `seq` is allocated at INSERT, before commit. Transaction A can hold seq 10 uncommitted while B commits 11. A compactor that read max(seq) = 11 and deleted `seq <= 11` would erase A's row when A commits. Appenders therefore take the **shared** lock on the document key before they allocate any seq (inside `append_updates`) and hold it until commit; the compactor takes the **exclusive** lock, so it never runs while a lower seq is uncommitted, and any later appender allocates a higher seq. A lock timeout only postpones the compaction. Keys are taken in sorted order so two appenders cannot deadlock. The price: appends to that document wait while a compaction runs.

I checked that the test can see this bug. `scripts/mutation-nolock.sh` replaces `append_updates` by a version without the lock and runs the 5,000-append / 4-gateway test repeatedly; see `results/mutation-nolock.json` and PROGRESS.md for how often the verifier then reports a lost acknowledged update.

`Y.mergeUpdates` needs no `Y.Doc`. A unit test merges random histories in random order, in random groupings and in two stages with holes that later fill, and the document is always identical.

## 9. Presence

One `Awareness` per room with no local state. A client's awareness update is applied with the connection as origin, sent to the other local sockets and published (kind awareness). The ids a connection announced are remembered; when the socket closes they are removed and the removal is broadcast and published. After a gateway crash, peers on other gateways drop the ghost after 30 s (the y-protocols timeout; clients refresh every 15 s). Awareness frames are dropped, not queued, for a socket whose send buffer is above 256 KiB; above 4 MiB the socket is closed (1013) and the client resyncs.

## 10. Auth and access

JWT HS256 (`jose`), checked at the upgrade: signature, issuer, audience, expiry. A timer closes the socket with 4401 at `exp`; the provider asks its token callback for a new token and reconnects. Failures answer 401/403/404 on the HTTP handshake; the detailed reason goes to the log, not to the client. Document access: the owner and members have their role, otherwise the document's `linkAccess` level (`none`, `view`, `edit`), otherwise 403. `POST /auth/dev-token` exists only with `AUTH_DEV_LOGIN=1`: it is a lab shortcut (anyone can mint a token), not a login system.

## 11. Client provider

Local edits (`doc.on('update')` with origin not the provider) get a `seq` and go into `pending`. After every connect: HELLO, then my step1, my awareness, and **all pending updates merged into one EDIT**. ACK removes an entry and fires `acked(seq, update)`. Reconnect delay is `random(0, min(5 s, 100 ms * 2^n))` (full jitter), so clients of a dead gateway do not return in the same millisecond. 4403 and 4404 stop the provider.

## 12. Deployment (compose project `collab-backend`)

HAProxy 3.0 in front of N gateway containers (`docker compose up --scale gateway=N`), no Kubernetes on this host. HAProxy resolves the `gateway` service name through Docker DNS (`server-template`), checks `/healthz` every second (`fall 3`, `timeout check 4s`), and `on-marked-down shutdown-sessions` drops the sockets of a dead node so clients reconnect at once. The check timeout is a lesson from the first calibration run: with the default (equal to the 1 s interval) a gateway at its CPU quota answered `/healthz` slowly, HAProxy marked the only server down and `shutdown-sessions` closed all 543 sockets at once (1006), and every later upgrade got a 503; so an overloaded node was turned into an outage. A dead node is still found in about 3 s (a refused connection fails a check at once). The health check is liveness only: if it followed Postgres, a Postgres outage would evict every client. `LB_MODE=hash` swaps in `balance uri` + `hash-type consistent`, which hashes the path only, so all editors of a document land on one gateway. Each gateway is capped at 0.4 vCPU (10 ms CFS period) on cores 19-20 so that 1, 2 and 4 nodes mean something on three shared cores; the cap is the knob `GW_CPU_QUOTA_US`. Everything is single-host.

## 13. Observability

Metrics (prom-client, one registry per gateway, no per-document labels) are on `GET /metrics`; the names are listed in `tests/integration/observability.test.ts`, which fails if one of them disappears. One Prometheus scrapes every 2 s and finds the gateways through Docker DNS (`dns_sd_configs` on the service name), so `--scale gateway=N` needs no config edit. One Grafana has the datasource and the dashboard `collab` provisioned from `deploy/grafana/` (the JSON is generated by `scripts/gen-dashboard.py`, because 14 panels differ only in query and unit). The sync-latency histogram on the server measures from the origin gateway receiving the EDIT to the write on the recipient socket (remote path: the receive time travels inside the Redis envelope, valid because all gateways share one host clock); the client-observed latency comes from k6, not from the server.

Two measurement details I got wrong first and fixed: (1) `monitorEventLoopDelay({resolution: 10})` reports 10 ms for an idle loop (its timer fires every 10 ms and the interval is recorded), so I subtract the resolution and the idle value is 0; (2) the ack-latency histogram needs buckets up to several seconds, because on this host a Postgres commit sometimes takes hundreds of milliseconds.

Tracing follows one edit only. A client that wants a trace puts a W3C `traceparent` into its EDIT frame (`sendTracedEdit`); a gateway creates spans only when that field is non-empty, so an untraced edit pays one string comparison. The parent is passed by hand (no async context): the context rides inside the protocol itself (EDIT frame, then Redis envelope, then the UPDATE_T frame to the recipient), which is the only way it can cross two gateways and a browser. Spans: `client.edit` > `gateway.edit` > `redis.publish` > `gateway.redis_receive` > `gateway.fanout` > `client.apply`, and `persist.wait` (attribute: group-commit batch size) as a sibling of the publish. Export is OTLP/HTTP to a Jaeger all-in-one under the compose profile `obs`; the gateway's own `traced_edit` log line carries the `trace_id`. `tests/integration/observability.test.ts` proves the span tree and the parent links with an in-memory exporter on two gateways, and that an ordinary edit creates no span at all.

Logs are pino JSON lines (`time, level, msg, gw, doc, conn, user, code, reason, ms, trace_id`). The test feeds a token through both the header and the query string and asserts that neither the token, its payload, nor document content ever appears in the log output.

## 14. Load-test method and what the baseline showed

`loadtest/k6/editors.js` runs in the `grafana/k6:1.4.0` container on core 21. One k6 VU hosts 20 editors, each its own WebSocket. An editor appends a token `<13-digit ms>:<editor>;` to its document every 0.5 s (jittered, open loop: the timer fires whether or not the previous ack arrived, so a slow server cannot slow the offered load and hide its own latency). Every other editor of that document decodes the update with a hand-written Yjs decoder and records `now - timestamp in the token`; same process, same clock, 1 ms resolution. That is the end-to-end sync latency. The ladder adds `STEP_EDITORS` editors per 45 s step; only the last 30 s of each step count.

Why it is built this way, and what I learnt:
- **A knee needs the generator not to be the limit.** k6 has one core. Decoding every update cost 86 % of it at 500 editors, so large ladders decode every 4th update (`LATENCY_SAMPLE_EVERY`); a step is invalid when k6 uses more than 85 % of its core, which marks the top of the 4-gateway ladders invalid instead of letting a k6 stall pass as a server knee.
- **Server histograms are not enough.** With one gateway at 500 editors the server-side sync latency p99 was 7 ms while end-to-end p99 was 202 ms: the waiting happens in socket queues while the process is throttled by its CPU quota, before the server's clock starts. Only the end-to-end number shows the knee.
- **The load balancer is part of the system under test.** At the quota a gateway answered `/healthz` slowly, HAProxy marked it down and `shutdown-sessions` closed all of its sockets. I raised the check timeout to 4 s and `fall` to 3 (section 12) and kept the liveness semantics; a node that cannot answer for 3 checks in a row is still evicted, which was seen once past the knee (LOADTEST.md E1).
- **The acknowledged-edit audit runs after every ladder**, past the knee too: k6 prints each editor's last acknowledged clock, `scripts/verify.ts` merges snapshot + log from Postgres and checks the state vector covers it. 0 missing in all 25 runs so far.
- **Baseline scaling is honest, not flattering.** One to two gateways gave about 1.5x sustained editors, two to four gave 1.0x on this host (shared cores, k6 on the same host, round-robin routing so every gateway handles every document). Section 17 reports what hash routing (O3) and batching (O1) did to this.

## 15. Things I know are not perfect

- The dev login is not authentication in any real sense.
- Compaction takes an exclusive lock per document; a very large document makes appends to it wait for the merge.
- The second catch-up after a Redis reconnect is a time bound, not a proof. It fails only if a commit takes longer than `CATCHUP_RECHECK_MS` after a lost publish.
- Presence after a gateway crash lingers up to 30 s.
- No TLS; the gateway is meant to sit behind something that terminates it.

## 16. Failure tests (`scripts/failure/run.ts`, results in `results/failure/`)

**Harness.** 40 real Yjs clients (the shared provider) on 8 documents through HAProxy, each editing at 8 operations per second (inserts of a unique token, and deletes, at random positions) for 60 s. At t = 20 s one fault is injected. After the editing stops the harness waits until every client's pending list is empty and then checks four things: (1) the acknowledged-edit audit: every Yjs id that came back in an ACK is covered by the state rebuilt from Postgres (`scripts/verify.ts`; a negative control with one invented id must report exactly one missing item); (2) every client's text equals the text rebuilt from Postgres; (3) nothing is left unacknowledged; (4) no container other than the intended victim restarted. A repetition passes only if all four hold. Before every repetition the tables are emptied and the gateways restarted.

**Result: 5 repetitions per scenario, all passed, 0 missing acknowledged items in about 764,000 acknowledged items** (table in `results/failure_summary.md`; timeline `results/failure_timeline.png`). What each fault does, from the measurements:

- **Gateway killed (SIGKILL, the one with most connections).** HAProxy marks the node down after 0.65 to 1.5 s (`inter 1s`, `fall 3`, plus detection of the reset sockets). The clients of the dead gateway reconnect with jittered backoff: p50 0.2 s with 4 gateways (a retry usually lands on a live node), 0.85 s with 2, p95 about 1 to 1.3 s. The longest ack latency after the kill is 0.7 to 1.7 s: the unacknowledged edits of the dead gateway's clients are resent after the reconnect. The replacement container is started 15 s later; it receives no clients until new connections arrive, which is visible in the timeline.
- **Consistent hashing (`LB_MODE=hash`).** The documents that moved when the node died are exactly the dead node's documents (2 to 5 of 8 documents per repetition; "only the dead gateway's documents moved" is true in 10 of 10). Reconnecting is slower than with round robin (1.7 s against 0.85 s with 2 gateways): a hash that maps to the dead node keeps failing until HAProxy has marked it down, while round robin hits a live node on every second attempt.
- **Redis restarted (`docker restart`, 1.0 to 1.4 s until the command returns).** No client is disconnected, acknowledgements never wait for Redis (longest 0.46 s), the gateways run 44 catch-ups (every open room twice: after the reconnect and 2 s later), and tokens written during the outage reach everybody late for about 1.9 s after the restart began.
- **Postgres cut off for 10 s (`docker network disconnect`).** Existing connections keep working and keep broadcasting; no client is closed. Acknowledgements stop for the length of the partition (longest 10.4 s) and the persist queue grows to about 1,500 updates (the 20,000 limit is not reached), then drains in a few seconds. A new connection for a document nobody has open is refused with HTTP 503 at the upgrade, because the access check needs Postgres; the client sees an abnormal close (1006) and retries with backoff, and succeeds 0.2 to 3.5 s after the partition ends. (My SPEC said 1013; the 1013 close is only used when Postgres disappears between the access check and the room load, which this test never hit.)

**What the failure tests found: a real convergence bug (fixed).** The first full run had the 4-gateway kill failing 2 of 5 and, with diagnosis added, 6 of 6 (`results/failure/before-fix/`): no acknowledged edit was lost (the audit passed), but one or two clients per run ended with a document that lacked most edits of three or four other authors for good. The reason is the room-open gap in section 7, point 4. The 2-gateway kill and the hash runs had passed because there the survivors already had every room open, so no room was born during the burst of reconnects. The fix and its deterministic test (IT10) are in section 7; after it the 4-gateway kill passed 10 of 10 repetitions (5 in the debugging run, 5 in the final run).

**Honest limits of this test.** All faults are injected by the Docker CLI on one host; Postgres and Redis are single instances (no failover to test). The harness measures "late-delivery window" as the last moment at which a token arrived more than 500 ms after its creation; it is a coarse number with one-second sampling. On this shared host Postgres sometimes stalls by itself for about 10 s (all gateways then log "Query read timeout" at the same instant); two of the five Redis repetitions contain such a stall (whole-run ack maximum 11.8 s and 6.8 s, no kill repetition does), which is why `longest ack latency` only counts the 25 s after the fault and the whole-run maximum is stored separately (`ack_max_whole_run_ms`).

## 17. Optimizations, the compaction cost and the final configuration

Three changes, each behind one environment variable so that a before/after is a single flag (numbers: LOADTEST.md "E4", `results/opt_summary.md`, plot `results/opt_p99.png`; 2 gateways, 400 editors for 240 s, 3 runs per variant, host load average 30 to 58, 0 missing acknowledged items in all runs):

- **O1 batching (`BATCH_MS`).** A room collects the updates it receives for `BATCH_MS`, merges them with `Y.mergeUpdates`, and sends one frame per recipient and one Redis publish per tick; the persist queue also merges same-document updates of a batch, and the ACK is sent after the publish of the merged update. It does reduce outgoing messages (5,087 / 4,750 / 4,278 per second at 5 / 10 / 20 ms against 6,385) but p99 does not improve (104 / 146 / 159 ms against 104 ms) and p50 rises by about the window. At this load a document sees about 16 updates per second, so a 5 ms window mostly holds one update. Dropped.
- **O2 compression (`WS_COMPRESSION=1`).** `permessage-deflate` (threshold 128 bytes, level 1) is negotiated only when the gateway offers it and the client asks for it (IT11 checks both sides; 400 of 400 connections negotiated it in the E4 runs). The updates are 30 to 100 bytes, the wire volume stayed at 0.21 MB/s, CPU went from 68 % to 76 % of the quota and p99 from 104 to 309 ms. Dropped; it is a "what didn't work".
- **O3 consistent hashing (`LB_MODE=hash`).** HAProxy hashes the URL path (`/ws/<docId>`) so all editors of a document share one gateway. p99 75 ms [57-78] against 104 ms [98-182], gateway CPU 59 % against 68 %. Kept. The failure tests show the cost: after a kill the dead node's clients reconnect more slowly (1.1 s with 4 gateways, 1.7 s with 2, against 0.2 s and 0.85 s with round robin) because a hash that points at the dead node keeps failing until HAProxy has marked it down; and only the dead node's documents move (10 of 10 repetitions). A few hot documents would load one gateway more than the others; I did not test that.

O1 and O3 together (5 ms) gave 60 ms [56-68], inside the spread of O3 alone, and ran at a lower host load, so the pair is not kept. **Final configuration: hash routing only.** With it, E1 ladder A at 4 gateways sustained 600 editors [500-600] against 400 [400-500] at 2 gateways (1.5x; round robin on the same day gave 1.25x), which is weak evidence because the ranges overlap.

**What a snapshot is worth, and what it costs (E6, `results/compaction.json`).** Loading a document of 50,000 single-token updates from the log took 275 ms in the server and 821 ms end to end for a client; from a snapshot it took 65 ms and 433 ms. Building that snapshot took 74 s (63 to 83 s), against 0.85 s for 10,000 rows: compaction cost grows far faster than the log, and the exclusive lock blocks appends meanwhile. The default of one compaction per 500 committed rows keeps every log far below that region; the stall is the reason not to raise `COMPACT_EVERY` casually. I did not find which part of the merge-and-delete is super-linear.
