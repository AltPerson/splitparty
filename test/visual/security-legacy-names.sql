-- Disposable D1 only. Seed historical strings using the original storage contract.
INSERT INTO guests VALUES ('00000000-0000-4000-8000-000000000701', 1);
INSERT INTO guest_sessions VALUES (
  'b59504219b78de9b9b62c7998c0d818f5e45201c75d5d1bbf8924e575b7f3708',
  '00000000-0000-4000-8000-000000000701', unixepoch(), unixepoch()+3600, unixepoch()+3600, NULL
);
INSERT INTO rooms (id, organizer_guest_id, name, created_at) VALUES (
  '00000000-0000-4000-8000-000000000702', '00000000-0000-4000-8000-000000000701',
  'Архів ' || char(8207) || ' ערב', 1
);
INSERT INTO room_invitations (room_id, token) VALUES (
  '00000000-0000-4000-8000-000000000702', printf('%043d', 701)
);
INSERT INTO participants (id, room_id, guest_id, display_name, normalized_name, created_at, claimed_at) VALUES (
  '00000000-0000-4000-8000-000000000703', '00000000-0000-4000-8000-000000000702',
  '00000000-0000-4000-8000-000000000701', 'Мая', 'мая', 1, 1
);
WITH RECURSIVE seq(n) AS (VALUES (1) UNION ALL SELECT n+1 FROM seq WHERE n < 51)
INSERT INTO participants (id, room_id, display_name, normalized_name, created_at)
SELECT printf('00000000-0000-4000-8000-%012d', 710+n), '00000000-0000-4000-8000-000000000702',
  CASE n WHEN 51 THEN char(8238) || 'Іра' ELSE printf('Profile %02d', n) || char(8207) END,
  CASE n WHEN 51 THEN char(8238) || 'іра' ELSE printf('profile %02d', n) || char(8207) END, 1 FROM seq;
