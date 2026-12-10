-- Cleanup schedules physical deletion by purge_at (including manual deletion).
-- Owned active-room admission retains its organizer-scoped expiry index.
DROP INDEX rooms_by_expiry;

DROP TRIGGER expense_no_new_departed_refs;
CREATE TRIGGER expense_no_new_departed_refs BEFORE UPDATE OF payer_id, consumer_ids ON expenses
WHEN NEW.payer_id <> OLD.payer_id OR NEW.consumer_ids <> OLD.consumer_ids BEGIN
  SELECT RAISE(ABORT, 'invalid_expense_references') WHERE EXISTS (
    SELECT 1 FROM participants WHERE room_id = NEW.room_id AND membership_state <> 'active'
      AND ((id = NEW.payer_id AND id <> OLD.payer_id) OR
        (id IN (SELECT value FROM json_each(NEW.consumer_ids)) AND id NOT IN (SELECT value FROM json_each(OLD.consumer_ids))))
  );
END;

DROP TRIGGER reconcile_expense_refs;
CREATE TRIGGER reconcile_expense_refs AFTER UPDATE OF payer_id, consumer_ids, deleted_at ON expenses
WHEN NEW.settlement_round_id IS NULL AND
  (NEW.payer_id <> OLD.payer_id OR NEW.consumer_ids <> OLD.consumer_ids OR NEW.deleted_at IS NOT OLD.deleted_at)
BEGIN
  DELETE FROM expense_participant_refs
    WHERE room_id = NEW.room_id AND expense_id = NEW.id AND participant_id IN (SELECT id FROM participants WHERE room_id = NEW.room_id)
      AND participant_id <> NEW.payer_id
      AND (NEW.deleted_at IS NOT NULL OR participant_id NOT IN (SELECT value FROM json_each(NEW.consumer_ids)));
  INSERT INTO expense_participant_refs (room_id, expense_id, participant_id)
    SELECT NEW.room_id, NEW.id, desired.id FROM (
      SELECT value AS id FROM json_each(NEW.consumer_ids) WHERE NEW.deleted_at IS NULL
      UNION SELECT NEW.payer_id
    ) AS desired WHERE NOT EXISTS (
      SELECT 1 FROM expense_participant_refs
      WHERE room_id = NEW.room_id AND participant_id = desired.id AND expense_id = NEW.id
    );
END;
