CREATE TABLE guest_retention_cutover (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  started_at INTEGER NOT NULL
) STRICT;
INSERT INTO guest_retention_cutover VALUES (1, unixepoch());

CREATE TABLE guest_session_rotations (
  source_hash TEXT PRIMARY KEY REFERENCES guest_sessions(token_hash) ON DELETE CASCADE,
  successor_hash TEXT NOT NULL UNIQUE,
  salt TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE guest_cleanup_cursor (
  kind TEXT PRIMARY KEY CHECK (kind = 'guests'),
  lower_rowid INTEGER NOT NULL,
  upper_rowid INTEGER NOT NULL,
  ceiling_rowid INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE orphan_guest_candidates (
  guest_id TEXT PRIMARY KEY REFERENCES guests(id) ON DELETE CASCADE,
  observed_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;

-- Full leading FK indexes make the orphan check and the final FK check bounded.
CREATE INDEX recovery_tokens_all_by_guest ON recovery_tokens(guest_id);
CREATE INDEX rooms_all_by_organizer ON rooms(organizer_guest_id);
CREATE INDEX settlement_rounds_by_finalizer ON settlement_rounds(finalizer_guest_id);
CREATE INDEX settlement_audit_by_actor ON settlement_audit(actor_guest_id);
