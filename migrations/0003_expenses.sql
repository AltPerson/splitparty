CREATE UNIQUE INDEX participants_by_room_and_id ON participants (room_id, id);

CREATE TABLE expenses (
  id TEXT PRIMARY KEY NOT NULL,
  room_id TEXT NOT NULL REFERENCES rooms (id),
  description TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 160),
  -- Keep the provisional API limit in worker/expense-http.ts in sync with this check.
  amount INTEGER NOT NULL CHECK (amount BETWEEN 1 AND 100000000),
  payer_id TEXT NOT NULL,
  consumer_ids TEXT NOT NULL CHECK (json_type(consumer_ids) = 'array' AND json_array_length(consumer_ids) > 0),
  creator_id TEXT NOT NULL,
  last_actor_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
  revision INTEGER NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
  deleted_at INTEGER CHECK (deleted_at IS NULL OR deleted_at = updated_at),
  settlement_round_id TEXT,
  UNIQUE (room_id, id),
  FOREIGN KEY (room_id, payer_id) REFERENCES participants (room_id, id),
  FOREIGN KEY (room_id, creator_id) REFERENCES participants (room_id, id),
  FOREIGN KEY (room_id, last_actor_id) REFERENCES participants (room_id, id)
) STRICT;

CREATE INDEX expenses_by_room_and_creation ON expenses (room_id, created_at DESC, id DESC);

CREATE TABLE expense_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room_id TEXT NOT NULL,
  expense_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('created', 'edited', 'deleted')),
  actor_guest_id TEXT NOT NULL REFERENCES guests (id),
  actor_participant_id TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  before_values TEXT CHECK (before_values IS NULL OR json_type(before_values) = 'object'),
  after_values TEXT NOT NULL CHECK (json_type(after_values) = 'object'),
  UNIQUE (expense_id, revision),
  CHECK ((action = 'created') = (before_values IS NULL)),
  FOREIGN KEY (room_id, expense_id) REFERENCES expenses (room_id, id),
  FOREIGN KEY (room_id, actor_participant_id) REFERENCES participants (room_id, id)
) STRICT;

CREATE INDEX expense_audit_by_room ON expense_audit (room_id, id DESC);

-- Retain foreign keys to every payer and consumer in the expense's audit snapshots.
CREATE TABLE expense_participant_refs (
  room_id TEXT NOT NULL,
  expense_id TEXT NOT NULL,
  participant_id TEXT NOT NULL,
  PRIMARY KEY (expense_id, participant_id),
  FOREIGN KEY (room_id, expense_id) REFERENCES expenses (room_id, id),
  FOREIGN KEY (room_id, participant_id) REFERENCES participants (room_id, id)
) STRICT;

CREATE INDEX expense_participant_refs_by_participant ON expense_participant_refs (room_id, participant_id);

CREATE TRIGGER expense_insert_guard BEFORE INSERT ON expenses BEGIN
  -- Check the conflicting key before SQLite can implicitly delete it with REPLACE.
  SELECT RAISE(ABORT, 'expense_replacement_forbidden')
    WHERE EXISTS (SELECT 1 FROM expenses WHERE id = NEW.id);
  SELECT RAISE(ABORT, 'expense_limit_reached')
    WHERE (SELECT count(*) FROM expenses WHERE room_id = NEW.room_id) >= 150;
  SELECT RAISE(ABORT, 'invalid_initial_expense')
    WHERE NEW.revision <> 1 OR NEW.deleted_at IS NOT NULL OR NEW.settlement_round_id IS NOT NULL
      OR NEW.creator_id <> NEW.last_actor_id OR NEW.created_at <> NEW.updated_at;
END;

CREATE TRIGGER expense_update_guard BEFORE UPDATE ON expenses BEGIN
  SELECT RAISE(ABORT, 'expense_history_immutable')
    WHERE OLD.deleted_at IS NOT NULL OR OLD.settlement_round_id IS NOT NULL
      OR NEW.id <> OLD.id OR NEW.room_id <> OLD.room_id
      OR NEW.creator_id <> OLD.creator_id OR NEW.created_at <> OLD.created_at;
  SELECT RAISE(ABORT, 'expense_round_assignment_disabled') WHERE NEW.settlement_round_id IS NOT NULL;
  SELECT RAISE(ABORT, 'invalid_expense_revision')
    WHERE NEW.revision <> OLD.revision + 1 OR NEW.updated_at < OLD.updated_at;
  SELECT RAISE(ABORT, 'invalid_expense_deletion')
    WHERE NEW.deleted_at IS NOT NULL AND (NEW.description <> OLD.description OR NEW.amount <> OLD.amount
      OR NEW.payer_id <> OLD.payer_id OR NEW.consumer_ids <> OLD.consumer_ids);
END;

CREATE TRIGGER expense_no_hard_delete BEFORE DELETE ON expenses BEGIN
  SELECT RAISE(ABORT, 'expense_history_immutable');
END;

-- The complete consumer selection lives on the expense row. Validate its same-room
-- references and strict ordinal ordering before recording each revision.
CREATE VIEW expense_audit_inputs AS
SELECT e.id, e.room_id, e.revision, e.last_actor_id, actor.guest_id, e.updated_at,
  json_object('description', e.description, 'amount', e.amount, 'payerId', e.payer_id,
    'consumerIds', json(e.consumer_ids), 'revision', e.revision, 'deletedAt', e.deleted_at) AS snapshot
FROM expenses AS e
JOIN rooms AS r ON r.id = e.room_id AND r.closed_at IS NULL
JOIN participants AS actor ON actor.id = e.last_actor_id AND actor.room_id = e.room_id AND actor.guest_id IS NOT NULL
WHERE EXISTS (SELECT 1 FROM participants WHERE id = e.payer_id AND room_id = e.room_id)
  AND NOT EXISTS (
    SELECT 1 FROM (
      SELECT value, type, lag(value) OVER (ORDER BY key) AS preceding FROM json_each(e.consumer_ids)
    ) AS consumer
    LEFT JOIN participants AS p ON p.id = consumer.value AND p.room_id = e.room_id
    WHERE consumer.type <> 'text' OR p.id IS NULL
      OR consumer.preceding >= consumer.value
  );

CREATE TRIGGER expense_track_participant_references AFTER INSERT ON expense_audit BEGIN
  INSERT INTO expense_participant_refs (room_id, expense_id, participant_id)
    SELECT NEW.room_id, NEW.expense_id, value FROM json_each(NEW.after_values, '$.consumerIds')
    UNION ALL SELECT NEW.room_id, NEW.expense_id, json_extract(NEW.after_values, '$.payerId')
    ON CONFLICT (expense_id, participant_id) DO NOTHING;
END;

CREATE TRIGGER expense_created AFTER INSERT ON expenses BEGIN
  INSERT INTO expense_audit (room_id, expense_id, action, actor_guest_id, actor_participant_id,
    occurred_at, revision, before_values, after_values)
    SELECT room_id, id, 'created', guest_id, last_actor_id, updated_at, revision, NULL, snapshot
    FROM expense_audit_inputs WHERE id = NEW.id;
  SELECT RAISE(ABORT, 'invalid_expense_references') WHERE changes() <> 1;
END;

CREATE TRIGGER expense_modified AFTER UPDATE ON expenses BEGIN
  INSERT INTO expense_audit (room_id, expense_id, action, actor_guest_id, actor_participant_id,
    occurred_at, revision, before_values, after_values)
    SELECT room_id, id, CASE WHEN NEW.deleted_at IS NULL THEN 'edited' ELSE 'deleted' END,
      guest_id, last_actor_id, updated_at, revision,
      json_object('description', OLD.description, 'amount', OLD.amount, 'payerId', OLD.payer_id,
        'consumerIds', json(OLD.consumer_ids), 'revision', OLD.revision, 'deletedAt', OLD.deleted_at), snapshot
    FROM expense_audit_inputs WHERE id = NEW.id;
  SELECT RAISE(ABORT, 'invalid_expense_references') WHERE changes() <> 1;
END;

CREATE TRIGGER expense_audit_no_replace BEFORE INSERT ON expense_audit
WHEN EXISTS (SELECT 1 FROM expense_audit WHERE id = NEW.id OR (expense_id = NEW.expense_id AND revision = NEW.revision))
BEGIN
  SELECT RAISE(ABORT, 'expense_audit_immutable');
END;

CREATE TRIGGER expense_audit_no_update BEFORE UPDATE ON expense_audit BEGIN
  SELECT RAISE(ABORT, 'expense_audit_immutable');
END;

CREATE TRIGGER expense_audit_no_delete BEFORE DELETE ON expense_audit BEGIN
  SELECT RAISE(ABORT, 'expense_audit_immutable');
END;
