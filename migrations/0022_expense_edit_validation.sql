-- The insert and reference-changing paths validate array order, uniqueness and types.
-- The update guard keeps room_id immutable. Room, actor and live references can still
-- change independently and must be checked even on a description edit or tombstone.
DROP TRIGGER validate_expense_edit;
CREATE TRIGGER validate_expense_edit AFTER UPDATE ON expenses
WHEN NEW.settlement_round_id IS NULL BEGIN
  SELECT RAISE(ABORT,'invalid_expense_references') WHERE CASE
    WHEN NEW.consumer_ids <> OLD.consumer_ids THEN
      NOT EXISTS (SELECT 1 FROM valid_current_expense WHERE id=NEW.id)
    ELSE
      NOT EXISTS (SELECT 1 FROM rooms WHERE id=NEW.room_id AND closed_at IS NULL AND deleted_at IS NULL)
      OR NOT EXISTS (SELECT 1 FROM participants WHERE room_id=NEW.room_id AND id=NEW.last_actor_id AND guest_id IS NOT NULL)
      OR NOT EXISTS (SELECT 1 FROM participants WHERE room_id=NEW.room_id AND id=NEW.payer_id)
      OR EXISTS (SELECT 1 FROM json_each(NEW.consumer_ids) AS c WHERE NOT EXISTS (
        SELECT 1 FROM participants AS p WHERE p.room_id=NEW.room_id AND p.id=c.value))
  END;
END;
