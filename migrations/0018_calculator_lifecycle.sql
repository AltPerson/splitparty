-- Drain old writers and scheduled cleanup before applying this migration.
CREATE TABLE calculator_cutover_check (
  effective_payments INTEGER CONSTRAINT calculator_cutover_requires_no_effective_payments CHECK(effective_payments=0)
) STRICT;
INSERT INTO calculator_cutover_check SELECT EXISTS (SELECT 1 FROM payments WHERE cancelled_at IS NULL);
DROP TABLE calculator_cutover_check;

DROP TRIGGER payment_version_on_seal;
DROP TRIGGER payment_recorded;
DROP TRIGGER payment_cancelled;
DROP TABLE payment_audit;
DROP TABLE payments;
ALTER TABLE payment_balance_versions RENAME TO calculation_versions;

ALTER TABLE rooms ADD COLUMN first_used_at INTEGER;
ALTER TABLE rooms ADD COLUMN purge_at INTEGER GENERATED ALWAYS AS (
  CASE WHEN deleted_at IS NOT NULL THEN min(deleted_at, expires_at) ELSE expires_at END
) VIRTUAL;
CREATE INDEX rooms_due_for_purge ON rooms(purge_at,id);

-- Retain the earliest verifiable prior business change. The original owner
-- participant and the invitation created with the room are exempt.
-- Undated legacy mutations use the latest possible second of use as a
-- conservative bound. Any earlier dated evidence still wins.
UPDATE rooms SET first_used_at=(
  SELECT min(changed_at) FROM (
    SELECT created_at AS changed_at FROM expenses WHERE room_id=rooms.id
    UNION ALL SELECT created_at FROM participants WHERE room_id=rooms.id
      AND guest_id IS NOT rooms.organizer_guest_id
    UNION ALL SELECT occurred_at FROM room_lifecycle_audit WHERE room_id=rooms.id
      AND action<>'delete'
    UNION ALL SELECT closed_at WHERE closed_at IS NOT NULL AND deleted_at IS NULL
    UNION ALL SELECT min(unixepoch(),expires_at-1,coalesce(deleted_at,expires_at-1))
      WHERE name_revision>0 OR (free_profile_changed=1 AND NOT EXISTS (
        -- The legacy cleanup's participant stage also sets this flag.
        SELECT 1 FROM room_cleanup WHERE room_id=rooms.id AND stage>=9
      ))
  )
);

CREATE TABLE room_use_days (
  guest_id TEXT NOT NULL REFERENCES guests(id),
  utc_day INTEGER NOT NULL,
  PRIMARY KEY (guest_id,utc_day)
) STRICT, WITHOUT ROWID;
CREATE INDEX room_use_days_expiry ON room_use_days(utc_day,guest_id);
INSERT OR IGNORE INTO room_use_days
  SELECT organizer_guest_id,first_used_at/86400 FROM rooms WHERE first_used_at/86400=unixepoch()/86400;

-- Each qualifying statement routes through the same atomic first-use write.
-- SQLite evaluates unixepoch() consistently throughout a statement and its triggers.
CREATE VIEW room_first_use AS SELECT id FROM rooms WHERE first_used_at IS NULL AND deleted_at IS NULL;
CREATE TRIGGER record_room_first_use INSTEAD OF INSERT ON room_first_use
WHEN EXISTS (SELECT 1 FROM room_first_use WHERE id=NEW.id) BEGIN
  SELECT raise(ABORT,'room_day_used') WHERE EXISTS (
    SELECT 1 FROM rooms r JOIN room_use_days d ON d.guest_id=r.organizer_guest_id
    WHERE r.id=NEW.id AND d.utc_day=unixepoch()/86400
  );
  INSERT INTO room_use_days SELECT organizer_guest_id,unixepoch()/86400 FROM rooms WHERE id=NEW.id;
  UPDATE rooms SET first_used_at=unixepoch() WHERE id=NEW.id;
END;

CREATE TRIGGER room_use_expense_add AFTER INSERT ON expenses BEGIN
  INSERT INTO room_first_use VALUES (NEW.room_id);
END;
CREATE TRIGGER room_use_expense_change AFTER UPDATE OF description,amount,payer_id,consumer_ids,deleted_at ON expenses
WHEN NEW.description IS NOT OLD.description OR NEW.amount IS NOT OLD.amount OR NEW.payer_id IS NOT OLD.payer_id
  OR NEW.consumer_ids IS NOT OLD.consumer_ids OR NEW.deleted_at IS NOT OLD.deleted_at BEGIN
  INSERT INTO room_first_use VALUES (NEW.room_id);
END;
CREATE TRIGGER room_use_participant_add AFTER INSERT ON participants
WHEN NEW.guest_id IS NOT (SELECT organizer_guest_id FROM rooms WHERE id=NEW.room_id) BEGIN
  INSERT INTO room_first_use VALUES (NEW.room_id);
END;
CREATE TRIGGER room_use_participant_change AFTER UPDATE OF guest_id,display_name,membership_version ON participants
WHEN NEW.guest_id IS NOT OLD.guest_id OR NEW.display_name IS NOT OLD.display_name
  OR NEW.membership_version IS NOT OLD.membership_version BEGIN
  INSERT INTO room_first_use VALUES (NEW.room_id);
END;
CREATE TRIGGER room_use_participant_remove AFTER DELETE ON participants
WHEN EXISTS (SELECT 1 FROM rooms WHERE id=OLD.room_id AND deleted_at IS NULL AND expires_at>unixepoch()) BEGIN
  INSERT INTO room_first_use VALUES (OLD.room_id);
END;
CREATE TRIGGER room_use_room_change AFTER UPDATE OF name,closed_at ON rooms
WHEN NEW.name IS NOT OLD.name OR NEW.closed_at IS NOT OLD.closed_at BEGIN
  INSERT INTO room_first_use VALUES (NEW.id);
END;
CREATE TRIGGER calculation_version_on_seal AFTER UPDATE OF sealed ON settlement_rounds
WHEN OLD.sealed=0 AND NEW.sealed=1 BEGIN
  INSERT INTO calculation_versions VALUES (NEW.room_id,1) ON CONFLICT(room_id) DO UPDATE SET version=version+1;
END;

CREATE TRIGGER used_allowance_blocks_new_room BEFORE INSERT ON rooms
WHEN NOT EXISTS (SELECT 1 FROM rooms WHERE id=NEW.id)
 AND EXISTS (SELECT 1 FROM room_use_days WHERE guest_id=NEW.organizer_guest_id AND utc_day=unixepoch()/86400)
BEGIN SELECT raise(ABORT,'room_day_used'); END;

CREATE TABLE foreign_room_holds (
  guest_id TEXT PRIMARY KEY REFERENCES guests(id),
  until_at INTEGER NOT NULL
) STRICT, WITHOUT ROWID;
CREATE INDEX foreign_room_holds_expiry ON foreign_room_holds(until_at,guest_id);
INSERT INTO foreign_room_holds
  SELECT p.guest_id,max(r.expires_at) FROM participants p JOIN rooms r ON r.id=p.room_id
  WHERE r.deleted_at IS NOT NULL AND r.expires_at>unixepoch() AND p.guest_id<>r.organizer_guest_id GROUP BY p.guest_id;

DROP TRIGGER room_tombstone_guard;
CREATE TRIGGER room_tombstone_guard BEFORE UPDATE OF deleted_at ON rooms
WHEN OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NOT OLD.deleted_at
BEGIN SELECT raise(ABORT,'room_history_immutable'); END;

CREATE TRIGGER hold_foreign_slots_on_delete AFTER UPDATE OF deleted_at ON rooms
WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL AND NEW.expires_at>unixepoch() BEGIN
  INSERT INTO foreign_room_holds
    SELECT guest_id,NEW.expires_at FROM participants WHERE room_id=NEW.id AND guest_id<>NEW.organizer_guest_id
    ON CONFLICT(guest_id) DO UPDATE SET until_at=max(until_at,excluded.until_at);
END;

CREATE TRIGGER held_foreign_room_join BEFORE INSERT ON participants
WHEN NEW.guest_id IS NOT NULL AND EXISTS (SELECT 1 FROM rooms r WHERE r.id=NEW.room_id AND r.organizer_guest_id<>NEW.guest_id)
 AND EXISTS (SELECT 1 FROM foreign_room_holds WHERE guest_id=NEW.guest_id AND until_at>unixepoch())
BEGIN SELECT raise(ABORT,'foreign_room_limit'); END;
CREATE TRIGGER held_foreign_room_claim BEFORE UPDATE OF guest_id ON participants
WHEN OLD.guest_id IS NULL AND NEW.guest_id IS NOT NULL
 AND EXISTS (SELECT 1 FROM foreign_room_holds WHERE guest_id=NEW.guest_id AND until_at>unixepoch())
BEGIN SELECT raise(ABORT,'foreign_room_limit'); END;

-- Restart progress against the new child order. Already deleted slices are safe to revisit.
DROP TRIGGER expense_no_hard_delete;
CREATE TRIGGER expense_no_hard_delete BEFORE DELETE ON expenses
WHEN NOT EXISTS (
  SELECT 1 FROM room_cleanup c JOIN rooms r ON r.id=c.room_id
  WHERE c.room_id=OLD.room_id AND (r.deleted_at IS NOT NULL OR r.expires_at<=unixepoch()) AND c.lease_until>unixepoch()
)
BEGIN SELECT raise(ABORT,'expense_history_immutable'); END;

DROP TRIGGER settlement_no_delete;
CREATE TRIGGER settlement_no_delete BEFORE DELETE ON settlement_rounds
WHEN NOT EXISTS (
  SELECT 1 FROM room_cleanup c JOIN rooms r ON r.id=c.room_id
  WHERE c.room_id=OLD.room_id AND (r.deleted_at IS NOT NULL OR r.expires_at<=unixepoch()) AND c.lease_until>unixepoch()
)
BEGIN SELECT raise(ABORT,'settlement_history_immutable'); END;

DROP TRIGGER settlement_audit_no_delete;
CREATE TRIGGER settlement_audit_no_delete BEFORE DELETE ON settlement_audit
WHEN NOT EXISTS (
  SELECT 1 FROM room_cleanup c JOIN rooms r ON r.id=c.room_id
  WHERE c.room_id=OLD.room_id AND (r.deleted_at IS NOT NULL OR r.expires_at<=unixepoch()) AND c.lease_until>unixepoch()
)
BEGIN SELECT raise(ABORT,'settlement_audit_immutable'); END;

DROP TRIGGER room_lifecycle_audit_no_delete;
CREATE TRIGGER room_lifecycle_audit_no_delete BEFORE DELETE ON room_lifecycle_audit
WHEN NOT EXISTS (
  SELECT 1 FROM room_cleanup c JOIN rooms r ON r.id=c.room_id
  WHERE c.room_id=OLD.room_id AND (r.deleted_at IS NOT NULL OR r.expires_at<=unixepoch()) AND c.lease_until>unixepoch()
)
BEGIN SELECT raise(ABORT,'room_lifecycle_audit_immutable'); END;

DROP TRIGGER room_lifecycle_no_delete;
CREATE TRIGGER room_lifecycle_no_delete BEFORE DELETE ON rooms
WHEN NOT EXISTS (
  SELECT 1 FROM room_cleanup c JOIN rooms r ON r.id=c.room_id
  WHERE c.room_id=OLD.id AND (r.deleted_at IS NOT NULL OR r.expires_at<=unixepoch()) AND c.lease_until>unixepoch()
)
BEGIN SELECT raise(ABORT,'room_history_immutable'); END;

DROP TRIGGER finalized_expense_ref_no_delete;
CREATE TRIGGER finalized_expense_ref_no_delete BEFORE DELETE ON expense_participant_refs
WHEN EXISTS (SELECT 1 FROM expenses WHERE room_id=OLD.room_id AND id=OLD.expense_id AND settlement_round_id IS NOT NULL)
 AND NOT EXISTS (
  SELECT 1 FROM room_cleanup c JOIN rooms r ON r.id=c.room_id
  WHERE c.room_id=OLD.room_id AND (r.deleted_at IS NOT NULL OR r.expires_at<=unixepoch()) AND c.lease_until>unixepoch()
)
BEGIN SELECT raise(ABORT,'expense_history_immutable'); END;

DELETE FROM room_cleanup;
DROP TABLE room_cleanup;
CREATE TABLE room_cleanup (
  room_id TEXT PRIMARY KEY REFERENCES rooms(id) ON DELETE CASCADE,
  owner TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  stage INTEGER NOT NULL DEFAULT 0 CHECK(stage BETWEEN 0 AND 8)
) STRICT, WITHOUT ROWID;
