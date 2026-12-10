ALTER TABLE rooms ADD COLUMN free_profile_changed INTEGER NOT NULL DEFAULT 0 CHECK (free_profile_changed IN (0, 1));

CREATE TRIGGER roster_unused_profile_removed AFTER DELETE ON participants BEGIN
  UPDATE rooms SET roster_version = roster_version + 1, free_profile_changed = 1 WHERE id = OLD.room_id;
END;

CREATE TRIGGER roster_free_profile_renamed AFTER UPDATE OF display_name ON participants
WHEN OLD.display_name IS NOT NEW.display_name BEGIN
  UPDATE rooms SET roster_version = roster_version + 1, free_profile_changed = 1 WHERE id = NEW.room_id;
END;
