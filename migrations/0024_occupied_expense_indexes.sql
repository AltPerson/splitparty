-- Both disjoint lifecycle indexes exclude deleted expenses. Keep enforcement
-- independent of the UI count and preserve primary-key and initial-state guards.
DROP INDEX occupied_expenses_by_room_creation;
DROP TRIGGER expense_insert_guard;
CREATE TRIGGER expense_insert_guard BEFORE INSERT ON expenses BEGIN
  -- Check the conflicting key before SQLite can implicitly delete it with REPLACE.
  SELECT RAISE(ABORT, 'expense_replacement_forbidden')
    WHERE EXISTS (SELECT 1 FROM expenses WHERE id = NEW.id);
  SELECT RAISE(ABORT, 'expense_limit_reached')
    WHERE ((SELECT count(*) FROM expenses WHERE room_id=NEW.room_id AND deleted_at IS NULL AND settlement_round_id IS NULL)
      + (SELECT count(*) FROM expenses WHERE room_id=NEW.room_id AND settlement_round_id IS NOT NULL)) >= 100;
  SELECT RAISE(ABORT, 'invalid_initial_expense')
    WHERE NEW.revision <> 1 OR NEW.deleted_at IS NOT NULL OR NEW.settlement_round_id IS NOT NULL
      OR NEW.creator_id <> NEW.last_actor_id OR NEW.created_at <> NEW.updated_at;
END;
