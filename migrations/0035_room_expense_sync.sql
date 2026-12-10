-- The same room-row write already advances sync_revision. Keep enough metadata
-- to serve a one-step expense change without scanning every retained expense.
ALTER TABLE rooms ADD COLUMN expense_additions INTEGER NOT NULL DEFAULT 0 CHECK(expense_additions>=0);
ALTER TABLE rooms ADD COLUMN expense_edits INTEGER NOT NULL DEFAULT 0 CHECK(expense_edits>=0);
ALTER TABLE rooms ADD COLUMN last_expense_id TEXT;
ALTER TABLE rooms ADD COLUMN last_expense_revision INTEGER;
UPDATE rooms SET (expense_additions,expense_edits) = (
  SELECT count(*), coalesce(sum(revision - 1 - (deleted_at IS NOT NULL)),0)
  FROM expenses WHERE expenses.room_id=rooms.id
) WHERE EXISTS (SELECT 1 FROM expenses WHERE room_id=rooms.id);

DROP TRIGGER room_sync_expense_added;
CREATE TRIGGER room_sync_expense_added AFTER INSERT ON expenses BEGIN
  UPDATE rooms SET sync_revision=sync_revision+1, last_expense_revision=sync_revision+1,
    last_expense_id=NEW.id, expense_additions=expense_additions+1
    WHERE id=NEW.room_id AND deleted_at IS NULL AND expires_at>unixepoch();
END;

DROP TRIGGER room_sync_expense_changed;
CREATE TRIGGER room_sync_expense_changed
AFTER UPDATE OF description,amount,payer_id,consumer_ids,deleted_at ON expenses
WHEN NEW.description IS NOT OLD.description OR NEW.amount IS NOT OLD.amount
  OR NEW.payer_id IS NOT OLD.payer_id OR NEW.consumer_ids IS NOT OLD.consumer_ids
  OR NEW.deleted_at IS NOT OLD.deleted_at
BEGIN
  UPDATE rooms SET sync_revision=sync_revision+1, last_expense_revision=sync_revision+1,
    last_expense_id=NEW.id, expense_edits=expense_edits+(NEW.deleted_at IS NULL)
    WHERE id=NEW.room_id AND deleted_at IS NULL AND expires_at>unixepoch();
END;
