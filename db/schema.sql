-- collab-backend schema. Idempotent: it is mounted as the Postgres init script
-- in compose and also run by `npm run migrate` (and by the test setup).

CREATE TABLE IF NOT EXISTS docs (
  id          uuid PRIMARY KEY,
  title       text NOT NULL,
  owner       text NOT NULL,
  link_access text NOT NULL DEFAULT 'none' CHECK (link_access IN ('none', 'view', 'edit')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS doc_members (
  doc_id  uuid NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
  user_id text NOT NULL,
  role    text NOT NULL CHECK (role IN ('editor', 'viewer')),
  PRIMARY KEY (doc_id, user_id)
);

-- Append-only log of Yjs updates. seq is allocated at INSERT time, before the
-- transaction commits, which is why compaction needs the advisory locks below.
-- No foreign key to docs: it would add a lookup to every appended row.
CREATE TABLE IF NOT EXISTS doc_updates (
  seq        bigserial PRIMARY KEY,
  doc_id     uuid NOT NULL,
  update     bytea NOT NULL,
  gateway    text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS doc_updates_doc_seq ON doc_updates (doc_id, seq);

-- One merged snapshot per document: state covers every row with seq <= upto_seq.
CREATE TABLE IF NOT EXISTS doc_snapshots (
  doc_id     uuid PRIMARY KEY,
  upto_seq   bigint NOT NULL,
  state      bytea NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- One round trip per group-commit batch. The shared advisory lock is taken
-- before any seq is allocated and released at commit; the compactor takes the
-- exclusive lock on the same key, so it never runs while a row with a lower
-- seq is still uncommitted. Keys are sorted so two appenders cannot deadlock.
CREATE OR REPLACE FUNCTION append_updates(p_docs uuid[], p_updates bytea[], p_gw text)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(s.d::text, 0))
    FROM (SELECT DISTINCT d FROM unnest(p_docs) AS d ORDER BY d) s;
  INSERT INTO doc_updates (doc_id, update, gateway)
    SELECT d, u, p_gw FROM unnest(p_docs, p_updates) AS t(d, u);
END $$;
