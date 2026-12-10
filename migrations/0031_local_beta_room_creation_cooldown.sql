DROP TRIGGER personal_room_creation_guard;
DROP TRIGGER personal_room_creation_count;

CREATE TABLE room_creator_cooldowns (
  guest_id TEXT PRIMARY KEY REFERENCES guests(id),
  expires_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX room_creator_cooldowns_expiry ON room_creator_cooldowns(expires_at, guest_id);

INSERT INTO room_creator_cooldowns
  SELECT organizer_guest_id, max(expires_at) FROM rooms
  WHERE expires_at > unixepoch() GROUP BY organizer_guest_id;

-- Fully purged rooms have no exact creation timestamp in the old ledger.
-- For those records, preserve the old UTC-day deadline during cutover.
INSERT INTO room_creator_cooldowns
  SELECT d.guest_id, (d.utc_day + 1) * 86400 FROM room_creator_days d
  WHERE d.utc_day = unixepoch() / 86400 AND NOT EXISTS (
    SELECT 1 FROM rooms WHERE organizer_guest_id = d.guest_id AND created_at / 86400 = d.utc_day
  )
  ON CONFLICT(guest_id) DO UPDATE SET expires_at = max(room_creator_cooldowns.expires_at, excluded.expires_at);
DROP TABLE room_creator_days;

CREATE TRIGGER personal_room_creation_guard BEFORE INSERT ON rooms
WHEN EXISTS (SELECT 1 FROM room_creator_cooldowns
  WHERE guest_id = NEW.organizer_guest_id AND expires_at > NEW.created_at)
BEGIN
  SELECT raise(ABORT, 'room_day_used');
END;

CREATE TRIGGER personal_room_creation_count AFTER INSERT ON rooms BEGIN
  INSERT INTO room_creator_cooldowns VALUES (NEW.organizer_guest_id, NEW.expires_at)
  ON CONFLICT(guest_id) DO UPDATE SET expires_at = excluded.expires_at;
END;
