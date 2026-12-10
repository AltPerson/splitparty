CREATE TABLE guests (
  id TEXT PRIMARY KEY NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE guest_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL CHECK (length(token_hash) = 64),
  guest_id TEXT NOT NULL REFERENCES guests (id),
  created_at INTEGER NOT NULL,
  idle_expires_at INTEGER NOT NULL,
  absolute_expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  CHECK (created_at < idle_expires_at AND idle_expires_at <= absolute_expires_at),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at)
) STRICT;

CREATE INDEX guest_sessions_by_guest ON guest_sessions (guest_id);

CREATE TABLE recovery_tokens (
  token_hash TEXT PRIMARY KEY NOT NULL CHECK (length(token_hash) = 64),
  guest_id TEXT NOT NULL REFERENCES guests (id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER,
  consumed_at INTEGER,
  claim_hash TEXT UNIQUE,
  CHECK (created_at < expires_at),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at),
  CHECK (consumed_at IS NULL OR (consumed_at >= created_at AND revoked_at IS NULL)),
  CHECK ((consumed_at IS NULL) = (claim_hash IS NULL)),
  CHECK (claim_hash IS NULL OR length(claim_hash) = 64)
) STRICT;

CREATE UNIQUE INDEX one_recovery_token_per_guest
  ON recovery_tokens (guest_id) WHERE revoked_at IS NULL AND consumed_at IS NULL;
