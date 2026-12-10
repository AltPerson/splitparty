ALTER TABLE calculation_versions ADD COLUMN finalized_count INTEGER NOT NULL DEFAULT 0 CHECK(finalized_count >= 0);

UPDATE calculation_versions SET finalized_count=(
  SELECT count(*) FROM expenses WHERE room_id=calculation_versions.room_id AND settlement_round_id IS NOT NULL
);

DROP TRIGGER calculation_version_on_seal;
CREATE TRIGGER calculation_version_on_seal AFTER UPDATE OF sealed ON settlement_rounds
WHEN OLD.sealed=0 AND NEW.sealed=1 BEGIN
  INSERT INTO calculation_versions(room_id,version,finalized_count)
    VALUES(NEW.room_id,1,CASE WHEN EXISTS (SELECT 1 FROM calculation_versions WHERE room_id=NEW.room_id)
      THEN json_array_length(NEW.selection)
      ELSE (SELECT count(*) FROM expenses WHERE room_id=NEW.room_id AND settlement_round_id IS NOT NULL) END)
    ON CONFLICT(room_id) DO UPDATE SET version=version+1, finalized_count=finalized_count+excluded.finalized_count;
END;

-- Serve the pending list in display order without an additional maintained index.
DROP INDEX expenses_pending_by_room;
CREATE INDEX expenses_pending_by_room ON expenses(room_id,created_at DESC,id DESC)
  WHERE deleted_at IS NULL AND settlement_round_id IS NULL;
