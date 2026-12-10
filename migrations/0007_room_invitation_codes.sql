ALTER TABLE room_invitations ADD COLUMN join_code TEXT CHECK (
  join_code IS NULL OR (
    length(CAST(join_code AS BLOB)) = 8
    AND length(join_code) = 8
    AND join_code NOT GLOB '*[^0123456789ABCDEFGHJKMNPQRSTVWXYZ]*'
  )
);
CREATE UNIQUE INDEX room_invitations_join_code ON room_invitations (join_code);

CREATE TRIGGER room_invitation_code_immutable
BEFORE UPDATE OF join_code ON room_invitations
WHEN OLD.join_code IS NOT NULL AND NEW.join_code IS NOT OLD.join_code
BEGIN
  SELECT RAISE(ABORT, 'room_invitation_code_immutable');
END;

CREATE TABLE room_code_rate_limits (
  bucket INTEGER PRIMARY KEY CHECK (bucket BETWEEN -1 AND 4095),
  window_start INTEGER NOT NULL,
  attempts INTEGER NOT NULL CHECK (attempts BETWEEN 1 AND 240)
) STRICT;
