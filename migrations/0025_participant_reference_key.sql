-- Participant-scoped reads and keyset purge share one physical B-tree.
-- Copy the actual reference set, including sealed selections and tombstone payers.
CREATE TABLE refs_by_participant (
  room_id TEXT NOT NULL,
  expense_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  PRIMARY KEY (room_id,participant_id,expense_id),
  FOREIGN KEY (room_id,expense_id) REFERENCES expenses(room_id,id),
  FOREIGN KEY (room_id,participant_id) REFERENCES participants(room_id,id)
) STRICT, WITHOUT ROWID;
INSERT INTO refs_by_participant SELECT room_id,expense_id,participant_id FROM expense_participant_refs;
DROP TRIGGER validate_expense_insert;
DROP TRIGGER reconcile_expense_refs;
DROP TABLE expense_participant_refs;
ALTER TABLE refs_by_participant RENAME TO expense_participant_refs;

CREATE TRIGGER validate_expense_insert AFTER INSERT ON expenses BEGIN
  SELECT raise(ABORT,'invalid_expense_references') WHERE NOT EXISTS (SELECT 1 FROM valid_current_expense WHERE id=NEW.id);
  INSERT INTO expense_participant_refs
    SELECT NEW.room_id,NEW.id,value FROM json_each(NEW.consumer_ids)
    UNION SELECT NEW.room_id,NEW.id,NEW.payer_id;
END;

CREATE TRIGGER reconcile_expense_refs AFTER UPDATE OF payer_id,consumer_ids,deleted_at ON expenses
WHEN NEW.settlement_round_id IS NULL AND
  (NEW.payer_id<>OLD.payer_id OR NEW.consumer_ids<>OLD.consumer_ids OR NEW.deleted_at IS NOT OLD.deleted_at)
BEGIN
  DELETE FROM expense_participant_refs
    WHERE room_id=NEW.room_id AND expense_id=NEW.id AND participant_id IN (SELECT id FROM participants WHERE room_id=NEW.room_id)
      AND participant_id<>NEW.payer_id
      AND (NEW.deleted_at IS NOT NULL OR participant_id NOT IN (SELECT value FROM json_each(NEW.consumer_ids)));
  INSERT INTO expense_participant_refs
    SELECT NEW.room_id,NEW.id,value FROM json_each(NEW.consumer_ids) WHERE NEW.deleted_at IS NULL
    UNION SELECT NEW.room_id,NEW.id,NEW.payer_id
    ON CONFLICT(room_id,expense_id,participant_id) DO NOTHING;
END;

CREATE TRIGGER finalized_expense_ref_no_insert BEFORE INSERT ON expense_participant_refs
WHEN EXISTS (SELECT 1 FROM expenses WHERE room_id=NEW.room_id AND id=NEW.expense_id AND settlement_round_id IS NOT NULL)
BEGIN SELECT raise(ABORT,'expense_history_immutable'); END;
CREATE TRIGGER finalized_expense_ref_no_update BEFORE UPDATE ON expense_participant_refs
WHEN EXISTS (SELECT 1 FROM expenses WHERE id IN (OLD.expense_id,NEW.expense_id) AND settlement_round_id IS NOT NULL)
BEGIN SELECT raise(ABORT,'expense_history_immutable'); END;
CREATE TRIGGER finalized_expense_ref_no_delete BEFORE DELETE ON expense_participant_refs
WHEN EXISTS (SELECT 1 FROM expenses WHERE room_id=OLD.room_id AND id=OLD.expense_id AND settlement_round_id IS NOT NULL)
 AND NOT EXISTS (
  SELECT 1 FROM room_cleanup c JOIN rooms r ON r.id=c.room_id
  WHERE c.room_id=OLD.room_id AND (r.deleted_at IS NOT NULL OR r.expires_at<=unixepoch()) AND c.lease_until>unixepoch()
)
BEGIN SELECT raise(ABORT,'expense_history_immutable'); END;
