CREATE TABLE rooms (
  id TEXT PRIMARY KEY NOT NULL,
  organizer_guest_id TEXT NOT NULL REFERENCES guests (id),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  created_at INTEGER NOT NULL,
  closed_at INTEGER,
  CHECK (closed_at IS NULL OR closed_at >= created_at)
) STRICT;

CREATE UNIQUE INDEX one_active_created_room
  ON rooms (organizer_guest_id) WHERE closed_at IS NULL;

CREATE TABLE room_invitations (
  room_id TEXT PRIMARY KEY NOT NULL REFERENCES rooms (id),
  token TEXT NOT NULL UNIQUE CHECK (length(token) = 43)
) STRICT;

CREATE TABLE participants (
  id TEXT PRIMARY KEY NOT NULL,
  room_id TEXT NOT NULL REFERENCES rooms (id),
  guest_id TEXT REFERENCES guests (id),
  display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 80),
  normalized_name TEXT NOT NULL CHECK (length(normalized_name) > 0),
  created_at INTEGER NOT NULL,
  claimed_at INTEGER,
  UNIQUE (room_id, normalized_name),
  UNIQUE (room_id, guest_id),
  CHECK ((guest_id IS NULL) = (claimed_at IS NULL)),
  CHECK (claimed_at IS NULL OR claimed_at >= created_at)
) STRICT;

CREATE INDEX memberships_by_guest ON participants (guest_id, room_id);
