DROP TRIGGER beta_expense_add;
DROP TRIGGER beta_expense_edit;

CREATE TRIGGER beta_expense_add BEFORE INSERT ON expenses BEGIN
  SELECT raise(ABORT, 'beta_finalized')
    WHERE EXISTS (SELECT 1 FROM settlement_rounds WHERE room_id = NEW.room_id AND sealed = 1);
  SELECT raise(ABORT, 'beta_add_limit')
    WHERE (SELECT count(*) FROM expenses WHERE room_id = NEW.room_id) >= 60;
  SELECT raise(ABORT, 'expense_limit_reached')
    WHERE (SELECT count(*) FROM expenses WHERE room_id = NEW.room_id AND deleted_at IS NULL) >= 50;
END;

CREATE TRIGGER beta_expense_edit BEFORE UPDATE OF description, amount, payer_id, consumer_ids ON expenses
WHEN NEW.description IS NOT OLD.description OR NEW.amount IS NOT OLD.amount
  OR NEW.payer_id IS NOT OLD.payer_id OR NEW.consumer_ids IS NOT OLD.consumer_ids
BEGIN
  SELECT raise(ABORT, 'beta_edit_limit')
    WHERE (SELECT edits FROM beta_expense_usage WHERE room_id = NEW.room_id) >= 100;
END;
