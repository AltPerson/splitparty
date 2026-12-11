CREATE TABLE credential_cleanup_cursor (
  kind TEXT PRIMARY KEY CHECK (kind IN ('guest_sessions', 'recovery_tokens')),
  lower_rowid INTEGER NOT NULL,
  upper_rowid INTEGER NOT NULL,
  ceiling_rowid INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
