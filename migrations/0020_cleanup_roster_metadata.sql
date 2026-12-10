-- Physical cleanup has already made the room inaccessible and owns the live lease.
DROP TRIGGER roster_unused_profile_removed;
CREATE TRIGGER roster_unused_profile_removed AFTER DELETE ON participants
WHEN NOT EXISTS (
  SELECT 1 FROM room_cleanup c JOIN rooms r ON r.id = c.room_id
  WHERE c.room_id = OLD.room_id AND c.lease_until > unixepoch()
    AND (r.deleted_at IS NOT NULL OR r.expires_at <= unixepoch())
) BEGIN
  UPDATE rooms SET roster_version = roster_version + 1, free_profile_changed = 1 WHERE id = OLD.room_id;
END;
