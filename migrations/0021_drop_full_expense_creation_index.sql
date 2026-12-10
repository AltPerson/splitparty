-- The room list reads only occupied expenses. ID lookups, foreign keys,
-- pending reads and cleanup use the remaining room/expense indexes.
DROP INDEX expenses_by_room_and_creation;
