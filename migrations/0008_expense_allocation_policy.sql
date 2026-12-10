ALTER TABLE expenses ADD COLUMN allocation_policy TEXT NOT NULL DEFAULT 'legacy_id_v1'
  CHECK (allocation_policy IN ('legacy_id_v1', 'payer_remainder_v1'));

-- The default classifies existing rows and detects old writers that omit the column.
CREATE TRIGGER expense_allocation_insert BEFORE INSERT ON expenses
WHEN NEW.allocation_policy IS NOT 'payer_remainder_v1' BEGIN
  SELECT RAISE(ABORT, 'expense_allocation_policy_required');
END;

CREATE TRIGGER expense_allocation_immutable BEFORE UPDATE OF allocation_policy ON expenses
WHEN NEW.allocation_policy IS NOT OLD.allocation_policy BEGIN
  SELECT RAISE(ABORT, 'expense_allocation_policy_immutable');
END;

DROP TRIGGER settlement_insert_guard;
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
  -- Independently verify the policy of each selected expense, including zero-value entries.
  SELECT RAISE(ABORT, 'invalid_settlement_balances')
    WHERE EXISTS (SELECT 1 FROM json_each(NEW.balances) WHERE type <> 'object'
        OR json_type(value, '$.participantId') IS NOT 'text' OR json_type(value, '$.balance') IS NOT 'integer')
      OR EXISTS (
        WITH selected AS (
          SELECT e.payer_id, e.amount, e.consumer_ids, e.allocation_policy,
            json_array_length(e.consumer_ids) AS consumers
          FROM expenses AS e JOIN json_each(NEW.selection) AS entry ON e.id = json_extract(entry.value, '$.expenseId')
        ), entries AS (
          SELECT payer_id AS participant_id,
            amount - CASE WHEN allocation_policy = 'payer_remainder_v1' THEN amount % consumers ELSE 0 END AS balance
          FROM selected
          UNION ALL
          SELECT c.value, -(e.amount / e.consumers + CASE WHEN e.allocation_policy = 'legacy_id_v1'
            AND c.key < e.amount % e.consumers THEN 1 ELSE 0 END)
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
