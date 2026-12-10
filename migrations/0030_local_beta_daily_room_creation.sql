-- Switch the beta's personal allowance from first use to successful creation.
DROP TRIGGER used_allowance_blocks_new_room;
DROP TRIGGER record_room_first_use;

CREATE TABLE room_creator_days (
  guest_id TEXT NOT NULL REFERENCES guests(id),
  utc_day INTEGER NOT NULL,
  PRIMARY KEY (guest_id, utc_day)
) STRICT, WITHOUT ROWID;
CREATE INDEX room_creator_days_expiry ON room_creator_days(utc_day, guest_id);

-- Retained rooms, including tombstones, provide the attributable same-day history.
INSERT INTO room_creator_days
  SELECT DISTINCT organizer_guest_id, created_at / 86400 FROM rooms
  WHERE created_at / 86400 = unixepoch() / 86400;

-- A purged room leaves only its first-use day. Carry its unexpired allowance
-- through to 0031. Retained rooms already have an exact creation timestamp.
INSERT OR IGNORE INTO room_creator_days (guest_id, utc_day)
  SELECT guest_id, utc_day FROM room_use_days WHERE utc_day = unixepoch() / 86400
  EXCEPT
  SELECT organizer_guest_id, first_used_at / 86400 FROM rooms
    WHERE first_used_at / 86400 = unixepoch() / 86400;
DROP TABLE room_use_days;

CREATE TRIGGER record_room_first_use INSTEAD OF INSERT ON room_first_use
WHEN EXISTS (SELECT 1 FROM room_first_use WHERE id = NEW.id) BEGIN
  UPDATE rooms SET first_used_at = unixepoch() WHERE id = NEW.id;
END;

CREATE TRIGGER personal_room_creation_guard BEFORE INSERT ON rooms
WHEN EXISTS (SELECT 1 FROM room_creator_days
  WHERE guest_id = NEW.organizer_guest_id AND utc_day = NEW.created_at / 86400)
BEGIN
  SELECT raise(ABORT, 'room_day_used');
END;

CREATE TRIGGER personal_room_creation_count AFTER INSERT ON rooms BEGIN
  INSERT INTO room_creator_days VALUES (NEW.organizer_guest_id, NEW.created_at / 86400);
END;
