-- A committed room change and its sync marker share the same transaction.
-- This is a current-state marker, not a log of every event delivered to clients.
ALTER TABLE rooms ADD COLUMN sync_revision INTEGER NOT NULL DEFAULT 0
  CHECK (sync_revision BETWEEN 0 AND 9007199254740991);

CREATE TRIGGER room_sync_metadata
AFTER UPDATE OF name, name_revision, roster_version, closed_at, deleted_at ON rooms
WHEN OLD.deleted_at IS NULL AND OLD.expires_at > unixepoch()
  AND (NEW.name IS NOT OLD.name OR NEW.name_revision IS NOT OLD.name_revision
    OR NEW.roster_version IS NOT OLD.roster_version OR NEW.closed_at IS NOT OLD.closed_at
    OR NEW.deleted_at IS NOT OLD.deleted_at)
BEGIN
  UPDATE rooms SET sync_revision = sync_revision + 1 WHERE id = NEW.id;
END;

CREATE TRIGGER room_sync_expense_added AFTER INSERT ON expenses BEGIN
  UPDATE rooms SET sync_revision = sync_revision + 1
    WHERE id = NEW.room_id AND deleted_at IS NULL AND expires_at > unixepoch();
END;

-- Assigning a final round changes many expenses. Only the seal below publishes
-- that operation. No-op edits and maintenance updates do not advance the marker.
CREATE TRIGGER room_sync_expense_changed
AFTER UPDATE OF description, amount, payer_id, consumer_ids, deleted_at ON expenses
WHEN NEW.description IS NOT OLD.description OR NEW.amount IS NOT OLD.amount
  OR NEW.payer_id IS NOT OLD.payer_id OR NEW.consumer_ids IS NOT OLD.consumer_ids
  OR NEW.deleted_at IS NOT OLD.deleted_at
BEGIN
  UPDATE rooms SET sync_revision = sync_revision + 1
    WHERE id = NEW.room_id AND deleted_at IS NULL AND expires_at > unixepoch();
END;

CREATE TRIGGER room_sync_finalized AFTER UPDATE OF sealed ON settlement_rounds
WHEN OLD.sealed = 0 AND NEW.sealed = 1
BEGIN
  UPDATE rooms SET sync_revision = sync_revision + 1
    WHERE id = NEW.room_id AND deleted_at IS NULL AND expires_at > unixepoch();
END;
