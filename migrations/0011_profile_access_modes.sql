DROP TRIGGER replace_profile_access_before_insert;
DROP INDEX one_recovery_token_per_guest;
DROP INDEX recovery_tokens_recent_profile_access;

CREATE UNIQUE INDEX one_recovery_token_per_guest_and_purpose
  ON recovery_tokens (guest_id, purpose) WHERE revoked_at IS NULL AND consumed_at IS NULL;
CREATE INDEX recovery_tokens_recent_profile_access
  ON recovery_tokens (guest_id, purpose, created_at DESC) WHERE credential_id IS NOT NULL;

CREATE TRIGGER replace_profile_access_before_insert
BEFORE INSERT ON recovery_tokens WHEN NEW.credential_id IS NOT NULL
BEGIN
  UPDATE recovery_tokens SET revoked_at = NEW.created_at, revoked_reason = 'replaced'
  WHERE guest_id = NEW.guest_id AND purpose = NEW.purpose AND revoked_at IS NULL AND consumed_at IS NULL;
END;

-- A transfer ends old access even when it was redeemed by a legacy Worker.
CREATE TRIGGER revoke_connect_after_transfer
AFTER UPDATE OF consumed_at ON recovery_tokens
WHEN NEW.purpose = 'transfer' AND OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL
BEGIN
  UPDATE recovery_tokens SET revoked_at = MAX(NEW.consumed_at, created_at), revoked_reason = 'revoked'
  WHERE guest_id = NEW.guest_id AND purpose = 'connect' AND revoked_at IS NULL AND consumed_at IS NULL;
END;
