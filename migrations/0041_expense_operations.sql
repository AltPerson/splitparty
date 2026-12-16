-- Older Workers can still insert a NULL pair during rollout and rollback.
ALTER TABLE expenses ADD COLUMN operation_id TEXT;
ALTER TABLE expenses ADD COLUMN operation_hash TEXT CHECK (
  (operation_id IS NULL AND operation_hash IS NULL) OR
  (operation_id IS NOT NULL AND length(operation_id) = 36 AND
   operation_hash IS NOT NULL AND length(operation_hash) = 64 AND operation_hash NOT GLOB '*[^0-9a-f]*')
);

CREATE UNIQUE INDEX expense_operation ON expenses(room_id, creator_id, operation_id)
  WHERE operation_id IS NOT NULL;

CREATE TRIGGER expense_operation_immutable BEFORE UPDATE OF operation_id, operation_hash ON expenses
WHEN NEW.operation_id IS NOT OLD.operation_id OR NEW.operation_hash IS NOT OLD.operation_hash
BEGIN
  SELECT raise(ABORT, 'expense_operation_immutable');
END;

-- REPLACE could otherwise delete a different expense through the new unique index.
CREATE TRIGGER expense_operation_no_replace BEFORE INSERT ON expenses
WHEN NEW.operation_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM expenses WHERE room_id = NEW.room_id AND creator_id = NEW.creator_id AND operation_id = NEW.operation_id AND id <> NEW.id
)
BEGIN
  SELECT raise(ABORT, 'expense_replacement_forbidden');
END;
