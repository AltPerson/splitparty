CREATE INDEX recovery_tokens_recent_profile_access ON recovery_tokens (guest_id, created_at DESC)
  WHERE credential_id IS NOT NULL;
