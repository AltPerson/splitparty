-- Historical sealed rows keep their original immutable representation. The
-- settlement API accepts up to 150 inputs for rooms populated before 0016.
ALTER TABLE expenses ADD COLUMN round_position INTEGER
  CHECK (round_position IS NULL OR (settlement_round_id IS NOT NULL AND round_position BETWEEN 0 AND 149));

DROP TRIGGER expense_update_guard;
CREATE TRIGGER expense_update_guard BEFORE UPDATE ON expenses BEGIN
  SELECT RAISE(ABORT, 'expense_history_immutable')
    WHERE OLD.deleted_at IS NOT NULL OR OLD.settlement_round_id IS NOT NULL
      OR NEW.id <> OLD.id OR NEW.room_id <> OLD.room_id
      OR NEW.creator_id <> OLD.creator_id OR NEW.created_at <> OLD.created_at;
  SELECT RAISE(ABORT, 'expense_round_assignment_forbidden')
    WHERE NEW.settlement_round_id IS NOT NULL AND (
      NEW.revision <> OLD.revision OR NEW.updated_at <> OLD.updated_at OR NEW.last_actor_id <> OLD.last_actor_id
      OR NEW.deleted_at IS NOT NULL OR NEW.description <> OLD.description OR NEW.amount <> OLD.amount
      OR NEW.payer_id <> OLD.payer_id OR NEW.consumer_ids <> OLD.consumer_ids
      OR NOT EXISTS (
        SELECT 1 FROM settlement_rounds AS s JOIN rooms AS r ON r.id=s.room_id
        WHERE s.id=NEW.settlement_round_id AND s.room_id=OLD.room_id AND s.sealed=0 AND r.closed_at IS NULL
          AND json_extract(s.selection, '$[' || NEW.round_position || '].expenseId')=OLD.id
          AND json_extract(s.selection, '$[' || NEW.round_position || '].expectedRevision')=OLD.revision
      )
    );
  SELECT RAISE(ABORT, 'invalid_expense_revision')
    WHERE NEW.settlement_round_id IS NULL AND (NEW.revision <> OLD.revision + 1 OR NEW.updated_at < OLD.updated_at);
  SELECT RAISE(ABORT, 'invalid_expense_deletion')
    WHERE NEW.deleted_at IS NOT NULL AND (NEW.description <> OLD.description OR NEW.amount <> OLD.amount
      OR NEW.payer_id <> OLD.payer_id OR NEW.consumer_ids <> OLD.consumer_ids);
END;

DROP TRIGGER settlement_assemble;
CREATE TRIGGER settlement_assemble AFTER INSERT ON settlement_rounds BEGIN
  -- Materialize the bounded selection once, then update by the existing rowid.
  -- Flattening this input can cause SQLite to rescan the JSON for every expense.
  UPDATE expenses SET settlement_round_id=NEW.id, round_position=target.position
    FROM (
      SELECT e.rowid AS expense_rowid, CAST(entry.key AS INTEGER) AS position
      FROM json_each(NEW.selection) AS entry CROSS JOIN expenses AS e
      WHERE e.id=json_extract(entry.value,'$.expenseId') AND e.room_id=NEW.room_id
        AND e.revision=json_extract(entry.value,'$.expectedRevision')
        AND e.settlement_round_id IS NULL AND e.deleted_at IS NULL
      LIMIT -1 OFFSET 0
    ) AS target
    WHERE expenses.rowid=target.expense_rowid;
  SELECT RAISE(ABORT, 'settlement_selection_conflict') WHERE changes() <> json_array_length(NEW.selection);
  UPDATE settlement_rounds SET sealed=1 WHERE id=NEW.id AND sealed=0;
  SELECT RAISE(ABORT, 'invalid_settlement_state') WHERE changes() <> 1;
  INSERT INTO settlement_audit (round_id,room_id,action,actor_participant_id,actor_guest_id,occurred_at)
    VALUES (NEW.id,NEW.room_id,'round_finalized',NEW.finalizer_participant_id,NEW.finalizer_guest_id,NEW.finalized_at);
  SELECT RAISE(ABORT, 'invalid_settlement_audit') WHERE changes() <> 1;
END;
