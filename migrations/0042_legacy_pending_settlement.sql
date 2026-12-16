-- A pre-beta room may have sealed history and outstanding expenses.
-- beta_expense_add prevents any new expenses after the first seal. The
-- existing selection and assembly guards check IDs, revisions and balances.
DROP TRIGGER beta_final_settlement;
CREATE TRIGGER beta_final_settlement BEFORE INSERT ON settlement_rounds BEGIN
  SELECT raise(ABORT, 'beta_finalized')
    WHERE EXISTS (SELECT 1 FROM settlement_rounds WHERE room_id = NEW.room_id AND sealed = 1)
      AND NOT EXISTS (SELECT 1 FROM expenses WHERE room_id = NEW.room_id
        AND deleted_at IS NULL AND settlement_round_id IS NULL);
  SELECT raise(ABORT, 'settlement_selection_conflict')
    WHERE json_array_length(NEW.selection) <> (SELECT count(*) FROM expenses
      WHERE room_id = NEW.room_id AND deleted_at IS NULL AND settlement_round_id IS NULL);
END;
