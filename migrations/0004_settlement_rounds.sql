CREATE TABLE settlement_rounds (
  id TEXT PRIMARY KEY NOT NULL,
  room_id TEXT NOT NULL REFERENCES rooms (id),
  sequence INTEGER NOT NULL CHECK (sequence BETWEEN 1 AND 150),
  finalizer_participant_id TEXT NOT NULL,
  finalizer_guest_id TEXT NOT NULL REFERENCES guests (id),
  finalized_at INTEGER NOT NULL,
  selection TEXT NOT NULL CHECK (json_type(selection) = 'array' AND json_array_length(selection) BETWEEN 1 AND 150),
  balances TEXT NOT NULL CHECK (json_type(balances) = 'array' AND json_array_length(balances) > 0),
  sealed INTEGER NOT NULL DEFAULT 0 CHECK (sealed IN (0, 1)),
  UNIQUE (room_id, sequence),
  UNIQUE (room_id, id),
  FOREIGN KEY (room_id, finalizer_participant_id) REFERENCES participants (room_id, id)
) STRICT, WITHOUT ROWID;

CREATE TABLE settlement_audit (
  round_id TEXT PRIMARY KEY NOT NULL,
  room_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action = 'round_finalized'),
  actor_participant_id TEXT NOT NULL,
  actor_guest_id TEXT NOT NULL REFERENCES guests (id),
  occurred_at INTEGER NOT NULL,
  FOREIGN KEY (room_id, round_id) REFERENCES settlement_rounds (room_id, id),
  FOREIGN KEY (room_id, actor_participant_id) REFERENCES participants (room_id, id)
) STRICT, WITHOUT ROWID;

CREATE INDEX expenses_pending_by_room ON expenses (room_id, id)
  WHERE deleted_at IS NULL AND settlement_round_id IS NULL;
CREATE INDEX expenses_by_round ON expenses (room_id, settlement_round_id, id)
  WHERE settlement_round_id IS NOT NULL;

DROP TRIGGER expense_update_guard;
CREATE TRIGGER expense_update_guard BEFORE UPDATE ON expenses BEGIN
  SELECT RAISE(ABORT, 'expense_history_immutable')
    WHERE OLD.deleted_at IS NOT NULL OR OLD.settlement_round_id IS NOT NULL
      OR NEW.id <> OLD.id OR NEW.room_id <> OLD.room_id
      OR NEW.creator_id <> OLD.creator_id OR NEW.created_at <> OLD.created_at;
  SELECT RAISE(ABORT, 'expense_round_assignment_forbidden')
    WHERE NEW.settlement_round_id IS NOT NULL AND (
      NEW.revision <> OLD.revision OR NEW.updated_at <> OLD.updated_at OR NEW.last_actor_id <> OLD.last_actor_id
      OR NEW.deleted_at IS NOT NULL OR NEW.description <> OLD.description OR NEW.amount <> OLD.amount
      OR NEW.payer_id <> OLD.payer_id OR NEW.consumer_ids <> OLD.consumer_ids
      OR NOT EXISTS (
        SELECT 1 FROM settlement_rounds AS s JOIN rooms AS r ON r.id = s.room_id
        JOIN json_each(s.selection) AS entry
        WHERE s.id = NEW.settlement_round_id AND s.room_id = OLD.room_id AND s.sealed = 0
          AND r.closed_at IS NULL AND json_extract(entry.value, '$.expenseId') = OLD.id
          AND json_extract(entry.value, '$.expectedRevision') = OLD.revision
      )
    );
  SELECT RAISE(ABORT, 'invalid_expense_revision')
    WHERE NEW.settlement_round_id IS NULL AND (NEW.revision <> OLD.revision + 1 OR NEW.updated_at < OLD.updated_at);
  SELECT RAISE(ABORT, 'invalid_expense_deletion')
    WHERE NEW.deleted_at IS NOT NULL AND (NEW.description <> OLD.description OR NEW.amount <> OLD.amount
      OR NEW.payer_id <> OLD.payer_id OR NEW.consumer_ids <> OLD.consumer_ids);
END;

DROP TRIGGER expense_modified;
CREATE TRIGGER expense_modified AFTER UPDATE ON expenses
WHEN NEW.settlement_round_id IS NULL BEGIN
  INSERT INTO expense_audit (room_id, expense_id, action, actor_guest_id, actor_participant_id,
    occurred_at, revision, before_values, after_values)
    SELECT room_id, id, CASE WHEN NEW.deleted_at IS NULL THEN 'edited' ELSE 'deleted' END,
      guest_id, last_actor_id, updated_at, revision,
      json_object('description', OLD.description, 'amount', OLD.amount, 'payerId', OLD.payer_id,
        'consumerIds', json(OLD.consumer_ids), 'revision', OLD.revision, 'deletedAt', OLD.deleted_at), snapshot
    FROM expense_audit_inputs WHERE id = NEW.id;
  SELECT RAISE(ABORT, 'invalid_expense_references') WHERE changes() <> 1;
END;

CREATE TRIGGER finalized_expense_no_new_audit BEFORE INSERT ON expense_audit
WHEN EXISTS (SELECT 1 FROM expenses WHERE id = NEW.expense_id AND settlement_round_id IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'expense_history_immutable');
END;

CREATE TRIGGER finalized_expense_ref_no_insert BEFORE INSERT ON expense_participant_refs
WHEN EXISTS (SELECT 1 FROM expenses WHERE id = NEW.expense_id AND settlement_round_id IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'expense_history_immutable');
END;

CREATE TRIGGER finalized_expense_ref_no_update BEFORE UPDATE ON expense_participant_refs
WHEN EXISTS (SELECT 1 FROM expenses WHERE id IN (OLD.expense_id, NEW.expense_id) AND settlement_round_id IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'expense_history_immutable');
END;

CREATE TRIGGER finalized_expense_ref_no_delete BEFORE DELETE ON expense_participant_refs
WHEN EXISTS (SELECT 1 FROM expenses WHERE id = OLD.expense_id AND settlement_round_id IS NOT NULL)
BEGIN
  SELECT RAISE(ABORT, 'expense_history_immutable');
END;

CREATE TRIGGER settlement_insert_guard BEFORE INSERT ON settlement_rounds BEGIN
  SELECT RAISE(ABORT, 'settlement_history_immutable') WHERE EXISTS (
    SELECT 1 FROM settlement_rounds WHERE id = NEW.id OR (room_id = NEW.room_id AND sequence = NEW.sequence)
  );
  SELECT RAISE(ABORT, 'room_closed') WHERE NOT EXISTS (
    SELECT 1 FROM rooms WHERE id = NEW.room_id AND closed_at IS NULL
  );
  SELECT RAISE(ABORT, 'settlement_actor_required') WHERE NOT EXISTS (
    SELECT 1 FROM participants WHERE room_id = NEW.room_id AND id = NEW.finalizer_participant_id
      AND guest_id = NEW.finalizer_guest_id
  );
  SELECT RAISE(ABORT, 'invalid_settlement_state')
    WHERE NEW.sealed <> 0 OR NEW.sequence <> (
      SELECT coalesce(max(sequence), 0) + 1 FROM settlement_rounds WHERE room_id = NEW.room_id
    );
  SELECT RAISE(ABORT, 'settlement_selection_conflict')
    WHERE EXISTS (SELECT 1 FROM json_each(NEW.selection) WHERE type <> 'object'
        OR json_type(value, '$.expenseId') IS NOT 'text' OR json_type(value, '$.expectedRevision') IS NOT 'integer')
      OR json_array_length(NEW.selection) <> (
        SELECT count(DISTINCT e.id) FROM expenses AS e JOIN json_each(NEW.selection) AS entry
          ON e.id = json_extract(entry.value, '$.expenseId') AND e.revision = json_extract(entry.value, '$.expectedRevision')
        WHERE e.room_id = NEW.room_id AND e.deleted_at IS NULL AND e.settlement_round_id IS NULL
      );
  -- Consumer arrays are already stored in ordinal ID order. Check the supplied
  -- engine result against those exact inputs, including remainder kopecks.
  SELECT RAISE(ABORT, 'invalid_settlement_balances')
    WHERE EXISTS (SELECT 1 FROM json_each(NEW.balances) WHERE type <> 'object'
        OR json_type(value, '$.participantId') IS NOT 'text' OR json_type(value, '$.balance') IS NOT 'integer')
      OR EXISTS (
        WITH selected AS (
          SELECT e.payer_id, e.amount, e.consumer_ids, json_array_length(e.consumer_ids) AS consumers
          FROM expenses AS e JOIN json_each(NEW.selection) AS entry ON e.id = json_extract(entry.value, '$.expenseId')
        ), entries AS (
          SELECT payer_id AS participant_id, amount AS balance FROM selected
          UNION ALL
          SELECT c.value, -(e.amount / e.consumers + (c.key < e.amount % e.consumers))
          FROM selected AS e JOIN json_each(e.consumer_ids) AS c
        ), expected AS (
          SELECT participant_id, sum(balance) AS balance FROM entries GROUP BY participant_id
        )
        SELECT 1 WHERE json_array_length(NEW.balances) <> (SELECT count(*) FROM expected)
          OR EXISTS (
            SELECT participant_id, balance FROM expected
            EXCEPT
            SELECT json_extract(value, '$.participantId'), json_extract(value, '$.balance') FROM json_each(NEW.balances)
          )
      );
END;

-- Complete assembly inside the INSERT. No caller can leave a writable round open.
CREATE TRIGGER settlement_assemble AFTER INSERT ON settlement_rounds BEGIN
  UPDATE expenses SET settlement_round_id = NEW.id
    WHERE room_id = NEW.room_id AND settlement_round_id IS NULL AND deleted_at IS NULL
      AND (id, revision) IN (
        SELECT json_extract(value, '$.expenseId'), json_extract(value, '$.expectedRevision') FROM json_each(NEW.selection)
      );
  SELECT RAISE(ABORT, 'settlement_selection_conflict') WHERE changes() <> json_array_length(NEW.selection);
  UPDATE settlement_rounds SET sealed = 1 WHERE id = NEW.id AND sealed = 0;
  SELECT RAISE(ABORT, 'invalid_settlement_state') WHERE changes() <> 1;
  INSERT INTO settlement_audit (round_id, room_id, action, actor_participant_id, actor_guest_id, occurred_at)
    VALUES (NEW.id, NEW.room_id, 'round_finalized', NEW.finalizer_participant_id, NEW.finalizer_guest_id, NEW.finalized_at);
  SELECT RAISE(ABORT, 'invalid_settlement_audit') WHERE changes() <> 1;
END;

CREATE TRIGGER settlement_seal_guard BEFORE UPDATE ON settlement_rounds BEGIN
  SELECT RAISE(ABORT, 'settlement_history_immutable')
    WHERE OLD.sealed <> 0 OR NEW.sealed <> 1 OR NEW.id <> OLD.id OR NEW.room_id <> OLD.room_id
      OR NEW.sequence <> OLD.sequence OR NEW.finalizer_participant_id <> OLD.finalizer_participant_id
      OR NEW.finalizer_guest_id <> OLD.finalizer_guest_id OR NEW.finalized_at <> OLD.finalized_at
      OR NEW.selection <> OLD.selection OR NEW.balances <> OLD.balances;
  SELECT RAISE(ABORT, 'invalid_settlement_state')
    WHERE NOT EXISTS (SELECT 1 FROM rooms WHERE id = NEW.room_id AND closed_at IS NULL)
      OR json_array_length(NEW.selection) <> (SELECT count(*) FROM expenses
        WHERE room_id = NEW.room_id AND settlement_round_id = NEW.id);
END;

CREATE TRIGGER settlement_no_delete BEFORE DELETE ON settlement_rounds BEGIN
  SELECT RAISE(ABORT, 'settlement_history_immutable');
END;

CREATE TRIGGER settlement_audit_insert_guard BEFORE INSERT ON settlement_audit BEGIN
  SELECT RAISE(ABORT, 'settlement_audit_immutable') WHERE EXISTS (
    SELECT 1 FROM settlement_audit WHERE round_id = NEW.round_id
  );
  SELECT RAISE(ABORT, 'invalid_settlement_audit') WHERE NOT EXISTS (
    SELECT 1 FROM settlement_rounds WHERE id = NEW.round_id AND room_id = NEW.room_id AND sealed = 1
      AND finalizer_participant_id = NEW.actor_participant_id AND finalizer_guest_id = NEW.actor_guest_id
      AND finalized_at = NEW.occurred_at
  );
END;

CREATE TRIGGER settlement_audit_no_update BEFORE UPDATE ON settlement_audit BEGIN
  SELECT RAISE(ABORT, 'settlement_audit_immutable');
END;

CREATE TRIGGER settlement_audit_no_delete BEFORE DELETE ON settlement_audit BEGIN
  SELECT RAISE(ABORT, 'settlement_audit_immutable');
END;

CREATE TRIGGER room_close_guard BEFORE UPDATE OF closed_at ON rooms BEGIN
  SELECT RAISE(ABORT, 'room_closure_immutable')
    WHERE OLD.closed_at IS NOT NULL AND OLD.closed_at IS NOT NEW.closed_at;
  SELECT RAISE(ABORT, 'pending_expenses_exist')
    WHERE NEW.closed_at IS NOT NULL AND OLD.closed_at IS NULL AND EXISTS (
      SELECT 1 FROM expenses WHERE room_id = OLD.id AND deleted_at IS NULL AND settlement_round_id IS NULL
    );
END;

CREATE TRIGGER room_no_replace BEFORE INSERT ON rooms BEGIN
  SELECT RAISE(ABORT, 'room_replacement_forbidden') WHERE EXISTS (SELECT 1 FROM rooms WHERE id = NEW.id);
  SELECT RAISE(ABORT, 'room_closure_immutable') WHERE NEW.closed_at IS NOT NULL;
END;
