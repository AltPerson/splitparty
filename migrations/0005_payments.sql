CREATE TABLE payment_balance_versions (
  room_id TEXT PRIMARY KEY NOT NULL REFERENCES rooms (id),
  version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9007199254740991)
) STRICT, WITHOUT ROWID;

CREATE TABLE payments (
  id TEXT PRIMARY KEY NOT NULL,
  room_id TEXT NOT NULL REFERENCES rooms (id),
  from_participant_id TEXT NOT NULL,
  to_participant_id TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK (amount BETWEEN 1 AND 9007199254740991),
  actor_guest_id TEXT NOT NULL REFERENCES guests (id),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  balance_version INTEGER NOT NULL CHECK (balance_version BETWEEN 0 AND 9007199254740991),
  created_at INTEGER NOT NULL,
  cancelled_at INTEGER CHECK (cancelled_at IS NULL OR cancelled_at >= created_at),
  UNIQUE (actor_guest_id, idempotency_key),
  UNIQUE (room_id, id),
  CHECK (from_participant_id <> to_participant_id),
  FOREIGN KEY (room_id, from_participant_id) REFERENCES participants (room_id, id),
  FOREIGN KEY (room_id, to_participant_id) REFERENCES participants (room_id, id)
) STRICT, WITHOUT ROWID;

CREATE INDEX payments_by_room ON payments (room_id, created_at DESC, id DESC);
CREATE INDEX effective_payments_by_room ON payments (room_id) WHERE cancelled_at IS NULL;

CREATE TABLE payment_audit (
  payment_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('payment_recorded', 'payment_cancelled')),
  actor_guest_id TEXT NOT NULL REFERENCES guests (id),
  actor_participant_id TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  PRIMARY KEY (payment_id, action),
  FOREIGN KEY (room_id, payment_id) REFERENCES payments (room_id, id),
  FOREIGN KEY (room_id, actor_participant_id) REFERENCES participants (room_id, id)
) STRICT, WITHOUT ROWID;

-- Existing Phase 04B rounds are part of version zero. Every later seal invalidates
-- a payment quote calculated from an earlier ledger snapshot.
CREATE TRIGGER payment_version_on_seal AFTER UPDATE OF sealed ON settlement_rounds
WHEN OLD.sealed = 0 AND NEW.sealed = 1 BEGIN
  INSERT INTO payment_balance_versions (room_id, version) VALUES (NEW.room_id, 1)
    ON CONFLICT (room_id) DO UPDATE SET version = version + 1;
  SELECT RAISE(ABORT, 'payment_version_write_failed') WHERE changes() <> 1;
END;

CREATE TRIGGER payment_insert_guard BEFORE INSERT ON payments BEGIN
  SELECT RAISE(ABORT, 'payment_history_immutable') WHERE EXISTS (
    SELECT 1 FROM payments WHERE id = NEW.id OR (actor_guest_id = NEW.actor_guest_id AND idempotency_key = NEW.idempotency_key)
  );
  SELECT RAISE(ABORT, 'payment_actor_required') WHERE NOT EXISTS (
    SELECT 1 FROM participants WHERE id = NEW.from_participant_id AND room_id = NEW.room_id AND guest_id = NEW.actor_guest_id
  );
  SELECT RAISE(ABORT, 'stale_payment_suggestion') WHERE NEW.balance_version <> coalesce((
    SELECT version FROM payment_balance_versions WHERE room_id = NEW.room_id
  ), 0);
  SELECT RAISE(ABORT, 'payment_history_immutable') WHERE NEW.cancelled_at IS NOT NULL;
END;

CREATE TRIGGER payment_update_guard BEFORE UPDATE ON payments BEGIN
  SELECT RAISE(ABORT, 'payment_history_immutable')
    WHERE OLD.cancelled_at IS NOT NULL OR NEW.cancelled_at IS NULL
      OR NEW.id <> OLD.id OR NEW.room_id <> OLD.room_id OR NEW.amount <> OLD.amount
      OR NEW.from_participant_id <> OLD.from_participant_id OR NEW.to_participant_id <> OLD.to_participant_id
      OR NEW.actor_guest_id <> OLD.actor_guest_id OR NEW.idempotency_key <> OLD.idempotency_key
      OR NEW.balance_version <> OLD.balance_version OR NEW.created_at <> OLD.created_at;
END;

CREATE TRIGGER payment_no_delete BEFORE DELETE ON payments BEGIN
  SELECT RAISE(ABORT, 'payment_history_immutable');
END;

CREATE TRIGGER payment_recorded AFTER INSERT ON payments BEGIN
  INSERT INTO payment_audit VALUES (NEW.id, NEW.room_id, 'payment_recorded', NEW.actor_guest_id, NEW.from_participant_id, NEW.created_at);
  SELECT RAISE(ABORT, 'payment_audit_write_failed') WHERE changes() <> 1;
  INSERT INTO payment_balance_versions (room_id, version) VALUES (NEW.room_id, 1)
    ON CONFLICT (room_id) DO UPDATE SET version = version + 1;
  SELECT RAISE(ABORT, 'payment_version_write_failed') WHERE changes() <> 1;
END;

CREATE TRIGGER payment_cancelled AFTER UPDATE ON payments BEGIN
  INSERT INTO payment_audit VALUES (NEW.id, NEW.room_id, 'payment_cancelled', NEW.actor_guest_id, NEW.from_participant_id, NEW.cancelled_at);
  SELECT RAISE(ABORT, 'payment_audit_write_failed') WHERE changes() <> 1;
  INSERT INTO payment_balance_versions (room_id, version) VALUES (NEW.room_id, 1)
    ON CONFLICT (room_id) DO UPDATE SET version = version + 1;
  SELECT RAISE(ABORT, 'payment_version_write_failed') WHERE changes() <> 1;
END;

CREATE TRIGGER payment_audit_insert_guard BEFORE INSERT ON payment_audit BEGIN
  SELECT RAISE(ABORT, 'payment_audit_immutable') WHERE EXISTS (
    SELECT 1 FROM payment_audit WHERE payment_id = NEW.payment_id AND action = NEW.action
  );
  SELECT RAISE(ABORT, 'invalid_payment_audit') WHERE NOT EXISTS (
    SELECT 1 FROM payments WHERE id = NEW.payment_id AND room_id = NEW.room_id
      AND actor_guest_id = NEW.actor_guest_id AND from_participant_id = NEW.actor_participant_id
      AND NEW.occurred_at = CASE NEW.action WHEN 'payment_recorded' THEN created_at ELSE cancelled_at END
  );
END;

CREATE TRIGGER payment_audit_no_update BEFORE UPDATE ON payment_audit BEGIN
  SELECT RAISE(ABORT, 'payment_audit_immutable');
END;

CREATE TRIGGER payment_audit_no_delete BEFORE DELETE ON payment_audit BEGIN
  SELECT RAISE(ABORT, 'payment_audit_immutable');
END;
