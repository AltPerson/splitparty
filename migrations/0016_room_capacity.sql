-- Apply with the matching Worker after draining old writers.
ALTER TABLE rooms ADD COLUMN expires_at INTEGER GENERATED ALWAYS AS (created_at + 86400) VIRTUAL;
CREATE INDEX rooms_by_expiry ON rooms(expires_at,id);
CREATE INDEX settlement_audit_by_room ON settlement_audit(room_id,round_id);
CREATE INDEX payment_audit_by_room ON payment_audit(room_id,payment_id,action);

DROP INDEX one_active_created_room;
CREATE INDEX owned_open_rooms ON rooms(organizer_guest_id,expires_at)
  WHERE closed_at IS NULL AND deleted_at IS NULL;
CREATE TRIGGER active_owned_room_limit BEFORE INSERT ON rooms
WHEN EXISTS (SELECT 1 FROM rooms WHERE organizer_guest_id=NEW.organizer_guest_id
  AND closed_at IS NULL AND deleted_at IS NULL AND expires_at>unixepoch())
BEGIN SELECT raise(ABORT,'active_room_exists'); END;

CREATE TABLE room_creation_days (
  utc_day INTEGER PRIMARY KEY,
  successful_creations INTEGER NOT NULL CHECK (successful_creations>0)
) STRICT;
-- Seed the current day with existing rooms. Future INSERTs count only on transaction commit.
INSERT INTO room_creation_days
  SELECT created_at/86400,count(*) FROM rooms WHERE created_at>=unixepoch()/86400*86400 GROUP BY created_at/86400;
CREATE TRIGGER room_creation_count AFTER INSERT ON rooms BEGIN
  INSERT INTO room_creation_days VALUES (NEW.created_at/86400,1)
    ON CONFLICT(utc_day) DO UPDATE SET successful_creations=successful_creations+1;
END;

CREATE TABLE room_cleanup (
  room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
  owner TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  stage INTEGER NOT NULL DEFAULT 0 CHECK(stage BETWEEN 0 AND 10)
) STRICT, WITHOUT ROWID;

CREATE INDEX occupied_expenses_by_room_creation ON expenses (room_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL;

CREATE TRIGGER retained_profile_limit BEFORE INSERT ON participants
WHEN (SELECT count(*) FROM participants WHERE room_id=NEW.room_id)>=15
BEGIN SELECT raise(ABORT,'roster_full'); END;


CREATE TRIGGER retained_foreign_room_join BEFORE INSERT ON participants
WHEN NEW.guest_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM rooms WHERE id=NEW.room_id AND organizer_guest_id<>NEW.guest_id)
  AND EXISTS (SELECT 1 FROM participants p JOIN rooms r ON r.id=p.room_id
    WHERE p.guest_id=NEW.guest_id AND r.organizer_guest_id<>NEW.guest_id
      AND r.id<>NEW.room_id AND r.expires_at>unixepoch())
BEGIN SELECT raise(ABORT,'foreign_room_limit'); END;

CREATE TRIGGER retained_foreign_room_claim BEFORE UPDATE OF guest_id ON participants
WHEN OLD.guest_id IS NULL AND NEW.guest_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM rooms WHERE id=NEW.room_id AND organizer_guest_id<>NEW.guest_id)
  AND EXISTS (SELECT 1 FROM participants p JOIN rooms r ON r.id=p.room_id
    WHERE p.guest_id=NEW.guest_id AND r.organizer_guest_id<>NEW.guest_id
      AND r.id<>NEW.room_id AND r.expires_at>unixepoch())
BEGIN SELECT raise(ABORT,'foreign_room_limit'); END;

DROP TRIGGER expense_insert_guard;

CREATE TRIGGER expense_insert_guard BEFORE INSERT ON expenses BEGIN
  -- Check the conflicting key before SQLite can implicitly delete it with REPLACE.
  SELECT RAISE(ABORT, 'expense_replacement_forbidden')
    WHERE EXISTS (SELECT 1 FROM expenses WHERE id = NEW.id);
  SELECT RAISE(ABORT, 'expense_limit_reached')
    WHERE (SELECT count(*) FROM expenses WHERE room_id = NEW.room_id AND deleted_at IS NULL) >= 100;
  SELECT RAISE(ABORT, 'invalid_initial_expense')
    WHERE NEW.revision <> 1 OR NEW.deleted_at IS NOT NULL OR NEW.settlement_round_id IS NOT NULL
      OR NEW.creator_id <> NEW.last_actor_id OR NEW.created_at <> NEW.updated_at;
END;

CREATE TRIGGER live_expenses_insert BEFORE INSERT ON expenses
WHEN NOT EXISTS (SELECT 1 FROM rooms WHERE id=NEW.room_id AND expires_at>unixepoch())
BEGIN SELECT raise(ABORT,'room_not_found'); END;

CREATE TRIGGER live_expenses_update BEFORE UPDATE ON expenses
WHEN NOT EXISTS (SELECT 1 FROM rooms WHERE id=NEW.room_id AND expires_at>unixepoch())
BEGIN SELECT raise(ABORT,'room_not_found'); END;

CREATE TRIGGER live_payments_insert BEFORE INSERT ON payments
WHEN NOT EXISTS (SELECT 1 FROM rooms WHERE id=NEW.room_id AND expires_at>unixepoch())
BEGIN SELECT raise(ABORT,'room_not_found'); END;

CREATE TRIGGER live_payments_update BEFORE UPDATE ON payments
WHEN NOT EXISTS (SELECT 1 FROM rooms WHERE id=NEW.room_id AND expires_at>unixepoch())
BEGIN SELECT raise(ABORT,'room_not_found'); END;

CREATE TRIGGER live_participants_insert BEFORE INSERT ON participants
WHEN NOT EXISTS (SELECT 1 FROM rooms WHERE id=NEW.room_id AND expires_at>unixepoch())
BEGIN SELECT raise(ABORT,'room_not_found'); END;

CREATE TRIGGER live_participants_update BEFORE UPDATE ON participants
WHEN NOT EXISTS (SELECT 1 FROM rooms WHERE id=NEW.room_id AND expires_at>unixepoch())
BEGIN SELECT raise(ABORT,'room_not_found'); END;

CREATE TRIGGER live_settlement_rounds_insert BEFORE INSERT ON settlement_rounds
WHEN NOT EXISTS (SELECT 1 FROM rooms WHERE id=NEW.room_id AND expires_at>unixepoch())
BEGIN SELECT raise(ABORT,'room_not_found'); END;

CREATE TRIGGER live_settlement_rounds_update BEFORE UPDATE ON settlement_rounds
WHEN NOT EXISTS (SELECT 1 FROM rooms WHERE id=NEW.room_id AND expires_at>unixepoch())
BEGIN SELECT raise(ABORT,'room_not_found'); END;

CREATE TRIGGER live_room_invitations_insert BEFORE INSERT ON room_invitations
WHEN NOT EXISTS (SELECT 1 FROM rooms WHERE id=NEW.room_id AND expires_at>unixepoch())
BEGIN SELECT raise(ABORT,'room_not_found'); END;

CREATE TRIGGER live_room_change BEFORE UPDATE OF name,closed_at,deleted_at ON rooms
WHEN OLD.expires_at<=unixepoch()
BEGIN SELECT raise(ABORT,'room_not_found'); END;

DROP TRIGGER expense_no_hard_delete;
CREATE TRIGGER expense_no_hard_delete BEFORE DELETE ON expenses WHEN NOT EXISTS (SELECT 1 FROM room_cleanup AS c JOIN rooms AS room ON room.id=c.room_id
      WHERE c.room_id=OLD.room_id AND room.expires_at<=unixepoch() AND c.lease_until>unixepoch())
BEGIN
  SELECT RAISE(ABORT, 'expense_history_immutable');
END;

DROP TRIGGER settlement_no_delete;
CREATE TRIGGER settlement_no_delete BEFORE DELETE ON settlement_rounds WHEN NOT EXISTS (SELECT 1 FROM room_cleanup AS c JOIN rooms AS room ON room.id=c.room_id
      WHERE c.room_id=OLD.room_id AND room.expires_at<=unixepoch() AND c.lease_until>unixepoch())
BEGIN
  SELECT RAISE(ABORT, 'settlement_history_immutable');
END;

DROP TRIGGER settlement_audit_no_delete;
CREATE TRIGGER settlement_audit_no_delete BEFORE DELETE ON settlement_audit WHEN NOT EXISTS (SELECT 1 FROM room_cleanup AS c JOIN rooms AS room ON room.id=c.room_id
      WHERE c.room_id=OLD.room_id AND room.expires_at<=unixepoch() AND c.lease_until>unixepoch())
BEGIN
  SELECT RAISE(ABORT, 'settlement_audit_immutable');
END;

DROP TRIGGER payment_no_delete;
CREATE TRIGGER payment_no_delete BEFORE DELETE ON payments WHEN NOT EXISTS (SELECT 1 FROM room_cleanup AS c JOIN rooms AS room ON room.id=c.room_id
      WHERE c.room_id=OLD.room_id AND room.expires_at<=unixepoch() AND c.lease_until>unixepoch())
BEGIN
  SELECT RAISE(ABORT, 'payment_history_immutable');
END;

DROP TRIGGER payment_audit_no_delete;
CREATE TRIGGER payment_audit_no_delete BEFORE DELETE ON payment_audit WHEN NOT EXISTS (SELECT 1 FROM room_cleanup AS c JOIN rooms AS room ON room.id=c.room_id
      WHERE c.room_id=OLD.room_id AND room.expires_at<=unixepoch() AND c.lease_until>unixepoch())
BEGIN
  SELECT RAISE(ABORT, 'payment_audit_immutable');
END;

DROP TRIGGER room_lifecycle_audit_no_delete;
CREATE TRIGGER room_lifecycle_audit_no_delete BEFORE DELETE ON room_lifecycle_audit WHEN NOT EXISTS (SELECT 1 FROM room_cleanup AS c JOIN rooms AS room ON room.id=c.room_id
      WHERE c.room_id=OLD.room_id AND room.expires_at<=unixepoch() AND c.lease_until>unixepoch())
BEGIN
  SELECT RAISE(ABORT, 'room_lifecycle_audit_immutable');
END;

DROP TRIGGER room_lifecycle_no_delete;
CREATE TRIGGER room_lifecycle_no_delete BEFORE DELETE ON rooms WHEN NOT EXISTS (SELECT 1 FROM room_cleanup AS c JOIN rooms AS room ON room.id=c.room_id
      WHERE c.room_id=OLD.id AND room.expires_at<=unixepoch() AND c.lease_until>unixepoch())
BEGIN
  SELECT RAISE(ABORT, 'room_history_immutable');
END;

DROP TRIGGER expense_created;
DROP TRIGGER expense_modified;
DROP TRIGGER expense_track_participant_references;
DROP TRIGGER finalized_expense_no_new_audit;
DROP VIEW expense_audit_inputs;
DROP TABLE expense_departed_impacts;
DROP TABLE expense_audit;

DROP TRIGGER finalized_expense_ref_no_insert;
DROP TRIGGER finalized_expense_ref_no_update;
DROP TRIGGER finalized_expense_ref_no_delete;
DROP TABLE expense_participant_refs;

CREATE TABLE expense_participant_refs (
  room_id TEXT NOT NULL,
  expense_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  PRIMARY KEY (room_id,expense_id,participant_id),
  FOREIGN KEY (room_id,expense_id) REFERENCES expenses(room_id,id),
  FOREIGN KEY (room_id,participant_id) REFERENCES participants(room_id,id)
) STRICT, WITHOUT ROWID;
CREATE INDEX expense_participant_refs_by_participant ON expense_participant_refs(room_id,participant_id);

-- Rebuild the current/finalized selections. Keep the tombstone payer only because the
-- existing expense row still has a payer FK and the roster deletion check uses this index.
INSERT INTO expense_participant_refs
  SELECT room_id,id,payer_id FROM expenses
  UNION
  SELECT e.room_id,e.id,j.value FROM expenses e,json_each(e.consumer_ids) j WHERE e.deleted_at IS NULL;

CREATE VIEW valid_current_expense AS
SELECT e.id FROM expenses e
JOIN rooms r ON r.id=e.room_id AND r.closed_at IS NULL AND r.deleted_at IS NULL
JOIN participants actor ON actor.room_id=e.room_id AND actor.id=e.last_actor_id AND actor.guest_id IS NOT NULL
WHERE EXISTS (SELECT 1 FROM participants WHERE room_id=e.room_id AND id=e.payer_id)
AND NOT EXISTS (
  SELECT 1 FROM (
    SELECT value,type,lag(value) OVER (ORDER BY key) AS preceding FROM json_each(e.consumer_ids)
  ) consumer
  LEFT JOIN participants p ON p.room_id=e.room_id AND p.id=consumer.value
  WHERE consumer.type<>'text' OR p.id IS NULL OR consumer.preceding>=consumer.value
);

CREATE TRIGGER validate_expense_insert AFTER INSERT ON expenses BEGIN
  SELECT raise(ABORT,'invalid_expense_references') WHERE NOT EXISTS (SELECT 1 FROM valid_current_expense WHERE id=NEW.id);
  INSERT INTO expense_participant_refs
    SELECT NEW.room_id,NEW.id,value FROM json_each(NEW.consumer_ids)
    UNION SELECT NEW.room_id,NEW.id,NEW.payer_id;
END;

CREATE TRIGGER validate_expense_edit AFTER UPDATE ON expenses
WHEN NEW.settlement_round_id IS NULL BEGIN
  SELECT raise(ABORT,'invalid_expense_references') WHERE NOT EXISTS (SELECT 1 FROM valid_current_expense WHERE id=NEW.id);
END;

CREATE TRIGGER reconcile_expense_refs AFTER UPDATE OF payer_id,consumer_ids,deleted_at ON expenses
WHEN NEW.settlement_round_id IS NULL AND
  (NEW.payer_id<>OLD.payer_id OR NEW.consumer_ids<>OLD.consumer_ids OR NEW.deleted_at IS NOT OLD.deleted_at)
BEGIN
  DELETE FROM expense_participant_refs
    WHERE room_id=NEW.room_id AND expense_id=NEW.id AND participant_id<>NEW.payer_id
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
 AND NOT EXISTS (SELECT 1 FROM room_cleanup AS c JOIN rooms AS room ON room.id=c.room_id
      WHERE c.room_id=OLD.room_id AND room.expires_at<=unixepoch() AND c.lease_until>unixepoch())
BEGIN SELECT raise(ABORT,'expense_history_immutable'); END;
