-- A guest may participate in several rooms. Existing profiles and audit history
-- stay attached to their rooms. Old hold rows age out via scheduled cleanup.
DROP TRIGGER retained_foreign_room_join;
DROP TRIGGER retained_foreign_room_claim;
DROP TRIGGER held_foreign_room_join;
DROP TRIGGER held_foreign_room_claim;
DROP TRIGGER hold_foreign_slots_on_delete;
