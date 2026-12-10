ALTER TABLE rooms ADD COLUMN deleted_at INTEGER CHECK (deleted_at >= created_at);
ALTER TABLE rooms ADD COLUMN roster_version INTEGER NOT NULL DEFAULT 0 CHECK (roster_version >= 0);

DROP INDEX one_active_created_room;
CREATE UNIQUE INDEX one_active_created_room
  ON rooms (organizer_guest_id) WHERE closed_at IS NULL AND deleted_at IS NULL;

ALTER TABLE participants ADD COLUMN membership_state TEXT NOT NULL DEFAULT 'active'
  CHECK (membership_state IN ('active', 'left', 'kicked'));
ALTER TABLE participants ADD COLUMN membership_version INTEGER NOT NULL DEFAULT 0 CHECK (membership_version >= 0);
ALTER TABLE participants ADD COLUMN return_granted_by TEXT;
ALTER TABLE participants ADD COLUMN lifecycle_actor_id TEXT;

CREATE TABLE room_lifecycle_audit (
  id INTEGER PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms (id),
  actor_id TEXT NOT NULL,
  subject_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('leave', 'kick', 'grant', 'revoke', 'return', 'close', 'delete')),
  version INTEGER NOT NULL,
  occurred_at INTEGER NOT NULL,
  FOREIGN KEY (room_id, actor_id) REFERENCES participants (room_id, id),
  FOREIGN KEY (room_id, subject_id) REFERENCES participants (room_id, id)
) STRICT;
CREATE INDEX room_lifecycle_audit_by_room ON room_lifecycle_audit (room_id, id);

CREATE TRIGGER room_lifecycle_audit_no_replace BEFORE INSERT ON room_lifecycle_audit
WHEN EXISTS (SELECT 1 FROM room_lifecycle_audit WHERE id = NEW.id) BEGIN
  SELECT RAISE(ABORT, 'room_lifecycle_audit_immutable');
END;
CREATE TRIGGER room_lifecycle_audit_no_update BEFORE UPDATE ON room_lifecycle_audit BEGIN
  SELECT RAISE(ABORT, 'room_lifecycle_audit_immutable');
END;
CREATE TRIGGER room_lifecycle_audit_no_delete BEFORE DELETE ON room_lifecycle_audit BEGIN
  SELECT RAISE(ABORT, 'room_lifecycle_audit_immutable');
END;
CREATE TRIGGER room_lifecycle_no_delete BEFORE DELETE ON rooms BEGIN
  SELECT RAISE(ABORT, 'room_history_immutable');
END;

CREATE TRIGGER room_tombstone_guard BEFORE UPDATE OF deleted_at ON rooms
WHEN OLD.deleted_at IS NOT NEW.deleted_at BEGIN
  SELECT RAISE(ABORT, 'room_history_immutable') WHERE OLD.deleted_at IS NOT NULL;
  SELECT RAISE(ABORT, 'room_financial_history_exists') WHERE
    EXISTS (SELECT 1 FROM expenses WHERE room_id = OLD.id)
    OR EXISTS (SELECT 1 FROM expense_audit WHERE room_id = OLD.id)
    OR EXISTS (SELECT 1 FROM expense_participant_refs WHERE room_id = OLD.id)
    OR EXISTS (SELECT 1 FROM settlement_rounds WHERE room_id = OLD.id)
    OR EXISTS (SELECT 1 FROM settlement_audit WHERE room_id = OLD.id)
    OR EXISTS (SELECT 1 FROM payments WHERE room_id = OLD.id)
    OR EXISTS (SELECT 1 FROM payment_audit WHERE room_id = OLD.id);
END;

CREATE TRIGGER membership_transition_guard
BEFORE UPDATE OF membership_state, membership_version, return_granted_by, lifecycle_actor_id ON participants
BEGIN
  SELECT RAISE(ABORT, 'invalid_membership_transition') WHERE
    NEW.guest_id IS NULL OR NEW.membership_version <> OLD.membership_version + 1
    OR NEW.lifecycle_actor_id IS NULL
    OR (NEW.membership_state <> 'kicked' AND NEW.return_granted_by IS NOT NULL)
    OR (SELECT organizer_guest_id FROM rooms WHERE id = OLD.room_id) = NEW.guest_id
    OR (NEW.membership_state = OLD.membership_state AND
      (NEW.membership_state <> 'kicked' OR (OLD.return_granted_by IS NULL) = (NEW.return_granted_by IS NULL)))
    OR (NEW.membership_state <> OLD.membership_state AND NOT (
      (OLD.membership_state = 'active' AND NEW.membership_state IN ('left', 'kicked'))
      OR (NEW.membership_state = 'active' AND (OLD.membership_state = 'left'
        OR (OLD.membership_state = 'kicked' AND OLD.return_granted_by IS NOT NULL)))
    ))
    OR (NEW.return_granted_by IS NOT NULL AND NEW.return_granted_by <> NEW.lifecycle_actor_id);
END;

CREATE TRIGGER membership_version_audit AFTER UPDATE OF membership_version ON participants BEGIN
  UPDATE rooms SET roster_version = roster_version + 1 WHERE id = NEW.room_id;
  INSERT INTO room_lifecycle_audit (room_id, actor_id, subject_id, action, version, occurred_at)
  VALUES (NEW.room_id, NEW.lifecycle_actor_id, NEW.id,
    CASE WHEN OLD.membership_state <> NEW.membership_state THEN
      CASE NEW.membership_state WHEN 'left' THEN 'leave' WHEN 'kicked' THEN 'kick' ELSE 'return' END
    WHEN NEW.return_granted_by IS NULL THEN 'revoke' ELSE 'grant' END,
    NEW.membership_version, unixepoch());
END;

CREATE TRIGGER roster_profile_added AFTER INSERT ON participants BEGIN
  UPDATE rooms SET roster_version = roster_version + 1 WHERE id = NEW.room_id;
END;
CREATE TRIGGER roster_profile_claimed AFTER UPDATE OF guest_id ON participants
WHEN OLD.guest_id IS NULL AND NEW.guest_id IS NOT NULL BEGIN
  UPDATE rooms SET roster_version = roster_version + 1 WHERE id = NEW.room_id;
END;

CREATE TRIGGER room_lifecycle_closed AFTER UPDATE OF closed_at ON rooms
WHEN OLD.closed_at IS NULL AND NEW.closed_at IS NOT NULL BEGIN
  INSERT INTO room_lifecycle_audit (room_id, actor_id, action, version, occurred_at)
  SELECT NEW.id, id, 'close', NEW.roster_version, NEW.closed_at
  FROM participants WHERE room_id = NEW.id AND guest_id = NEW.organizer_guest_id;
  UPDATE participants SET return_granted_by = NULL, membership_version = membership_version + 1,
    lifecycle_actor_id = (SELECT id FROM participants WHERE room_id = NEW.id AND guest_id = NEW.organizer_guest_id)
  WHERE room_id = NEW.id AND return_granted_by IS NOT NULL;
END;

CREATE TRIGGER room_lifecycle_deleted AFTER UPDATE OF deleted_at ON rooms
WHEN OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL BEGIN
  INSERT INTO room_lifecycle_audit (room_id, actor_id, action, version, occurred_at)
  SELECT NEW.id, id, 'delete', NEW.roster_version, NEW.deleted_at
  FROM participants WHERE room_id = NEW.id AND guest_id = NEW.organizer_guest_id;
  UPDATE participants SET return_granted_by = NULL, membership_version = membership_version + 1,
    lifecycle_actor_id = (SELECT id FROM participants WHERE room_id = NEW.id AND guest_id = NEW.organizer_guest_id)
  WHERE room_id = NEW.id AND return_granted_by IS NOT NULL;
END;

CREATE TABLE room_archives (
  room_id TEXT PRIMARY KEY REFERENCES rooms (id),
  participant_id TEXT NOT NULL,
  FOREIGN KEY (room_id, participant_id) REFERENCES participants (room_id, id)
) STRICT, WITHOUT ROWID;

CREATE TABLE expense_departed_impacts (
  expense_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  impact TEXT NOT NULL CHECK (json_type(impact) = 'array'),
  PRIMARY KEY (expense_id, revision),
  FOREIGN KEY (expense_id, revision) REFERENCES expense_audit (expense_id, revision)
) STRICT, WITHOUT ROWID;

CREATE TRIGGER expense_departed_impact_no_replace BEFORE INSERT ON expense_departed_impacts
WHEN EXISTS (SELECT 1 FROM expense_departed_impacts WHERE expense_id = NEW.expense_id AND revision = NEW.revision) BEGIN
  SELECT RAISE(ABORT, 'expense_audit_immutable');
END;
CREATE TRIGGER expense_departed_impact_no_update BEFORE UPDATE ON expense_departed_impacts BEGIN
  SELECT RAISE(ABORT, 'expense_audit_immutable');
END;
CREATE TRIGGER expense_departed_impact_no_delete BEFORE DELETE ON expense_departed_impacts BEGIN
  SELECT RAISE(ABORT, 'expense_audit_immutable');
END;

CREATE TRIGGER expense_live_room_insert BEFORE INSERT ON expenses BEGIN
  SELECT RAISE(ABORT, 'room_closed') WHERE NOT EXISTS (
    SELECT 1 FROM rooms WHERE id = NEW.room_id AND closed_at IS NULL AND deleted_at IS NULL
  );
  SELECT RAISE(ABORT, 'invalid_expense_references') WHERE EXISTS (
    SELECT 1 FROM participants WHERE room_id = NEW.room_id AND membership_state <> 'active'
      AND (id = NEW.payer_id OR id IN (SELECT value FROM json_each(NEW.consumer_ids)))
  );
END;

CREATE TRIGGER expense_no_new_departed_refs BEFORE UPDATE OF payer_id, consumer_ids ON expenses BEGIN
  SELECT RAISE(ABORT, 'invalid_expense_references') WHERE EXISTS (
    SELECT 1 FROM participants WHERE room_id = NEW.room_id AND membership_state <> 'active'
      AND ((id = NEW.payer_id AND id <> OLD.payer_id) OR
        (id IN (SELECT value FROM json_each(NEW.consumer_ids)) AND id NOT IN (SELECT value FROM json_each(OLD.consumer_ids))))
  );
END;
