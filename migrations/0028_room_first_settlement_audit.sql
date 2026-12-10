CREATE TABLE settlement_audit_copy (
  round_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action = 'round_finalized'),
  actor_participant_id TEXT NOT NULL,
  actor_guest_id TEXT NOT NULL REFERENCES guests (id),
  occurred_at INTEGER NOT NULL,
  PRIMARY KEY (room_id, round_id),
  FOREIGN KEY (room_id, round_id) REFERENCES settlement_rounds (room_id, id),
  FOREIGN KEY (room_id, actor_participant_id) REFERENCES participants (room_id, id)
) STRICT, WITHOUT ROWID;

INSERT INTO settlement_audit_copy (round_id, room_id, action, actor_participant_id, actor_guest_id, occurred_at)
SELECT round_id, room_id, action, actor_participant_id, actor_guest_id, occurred_at FROM settlement_audit;

DROP TRIGGER settlement_assemble;
DROP TABLE settlement_audit;
ALTER TABLE settlement_audit_copy RENAME TO settlement_audit;

CREATE TRIGGER settlement_audit_insert_guard BEFORE INSERT ON settlement_audit BEGIN
  SELECT RAISE(ABORT, 'settlement_audit_immutable') WHERE EXISTS (
    SELECT 1 FROM settlement_audit WHERE room_id=NEW.room_id AND round_id=NEW.round_id
  );
  SELECT RAISE(ABORT, 'invalid_settlement_audit') WHERE NOT EXISTS (
    SELECT 1 FROM settlement_rounds WHERE id=NEW.round_id AND room_id=NEW.room_id AND sealed=1
      AND finalizer_participant_id=NEW.actor_participant_id AND finalizer_guest_id=NEW.actor_guest_id
      AND finalized_at=NEW.occurred_at
  );
END;

CREATE TRIGGER settlement_audit_no_update BEFORE UPDATE ON settlement_audit BEGIN
  SELECT RAISE(ABORT, 'settlement_audit_immutable');
END;

CREATE TRIGGER settlement_audit_no_delete BEFORE DELETE ON settlement_audit
WHEN NOT EXISTS (
  SELECT 1 FROM room_cleanup c JOIN rooms r ON r.id=c.room_id
  WHERE c.room_id=OLD.room_id AND (r.deleted_at IS NOT NULL OR r.expires_at<=unixepoch()) AND c.lease_until>unixepoch()
)
BEGIN SELECT RAISE(ABORT, 'settlement_audit_immutable'); END;

CREATE TRIGGER settlement_assemble AFTER INSERT ON settlement_rounds BEGIN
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
