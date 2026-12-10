ALTER TABLE participants ADD COLUMN profile_invite_hash TEXT;

CREATE UNIQUE INDEX participant_profile_invite_hash ON participants(profile_invite_hash)
  WHERE profile_invite_hash IS NOT NULL;

-- Prevent a previous Worker or an outstanding general invitation from claiming
-- a finalized profile. Redeeming the organizer's credential clears it atomically.
CREATE TRIGGER finalized_profile_requires_invite BEFORE UPDATE OF guest_id ON participants
WHEN OLD.guest_id IS NULL AND NEW.guest_id IS NOT NULL
 AND EXISTS (SELECT 1 FROM settlement_rounds WHERE room_id = OLD.room_id AND sealed = 1)
 AND (OLD.profile_invite_hash IS NULL OR NEW.profile_invite_hash IS NOT NULL)
BEGIN
  SELECT raise(ABORT, 'profile_invitation_required');
END;
