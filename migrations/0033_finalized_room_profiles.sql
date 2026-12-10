-- Finalization seals the roster for new profiles. Claiming an existing profile is an UPDATE.
CREATE TRIGGER finalized_room_profile_insert BEFORE INSERT ON participants
WHEN EXISTS (SELECT 1 FROM settlement_rounds WHERE room_id = NEW.room_id AND sealed = 1)
BEGIN
  SELECT raise(ABORT, 'profile_creation_finalized');
END;
