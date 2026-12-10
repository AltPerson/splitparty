CREATE INDEX effective_payments_by_pair ON payments
  (room_id, from_participant_id, to_participant_id, amount)
  WHERE cancelled_at IS NULL;
