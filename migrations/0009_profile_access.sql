ALTER TABLE recovery_tokens ADD COLUMN purpose TEXT NOT NULL DEFAULT 'transfer'
  CHECK (purpose IN ('connect', 'transfer'));
ALTER TABLE recovery_tokens ADD COLUMN credential_id TEXT
  CHECK (credential_id IS NULL OR length(credential_id) = 36);
ALTER TABLE recovery_tokens ADD COLUMN issuer_hash TEXT
  CHECK (
    (credential_id IS NULL AND issuer_hash IS NULL AND purpose = 'transfer')
    OR (credential_id IS NOT NULL AND issuer_hash IS NOT NULL AND length(issuer_hash) = 64)
  );
ALTER TABLE recovery_tokens ADD COLUMN revoked_reason TEXT
  CHECK (revoked_reason IS NULL OR (revoked_at IS NOT NULL AND revoked_reason IN ('revoked', 'replaced')));

CREATE UNIQUE INDEX recovery_tokens_by_credential ON recovery_tokens (credential_id)
  WHERE credential_id IS NOT NULL;

-- Only an eligible INSERT can supersede the outstanding link. A failed insert rolls this back.
CREATE TRIGGER replace_profile_access_before_insert
BEFORE INSERT ON recovery_tokens WHEN NEW.credential_id IS NOT NULL
BEGIN
  UPDATE recovery_tokens SET revoked_at = NEW.created_at, revoked_reason = 'replaced'
  WHERE guest_id = NEW.guest_id AND revoked_at IS NULL AND consumed_at IS NULL;
END;
