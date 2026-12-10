DROP TRIGGER room_tombstone_guard;

CREATE TRIGGER room_tombstone_guard BEFORE UPDATE OF deleted_at ON rooms
WHEN OLD.deleted_at IS NOT NEW.deleted_at BEGIN
  SELECT RAISE(ABORT, 'room_history_immutable') WHERE OLD.deleted_at IS NOT NULL;
  SELECT RAISE(ABORT, 'pending_expenses_exist') WHERE EXISTS (
    SELECT 1 FROM expenses WHERE room_id = OLD.id AND deleted_at IS NULL AND settlement_round_id IS NULL
  );
END;

DROP TABLE room_archives;
