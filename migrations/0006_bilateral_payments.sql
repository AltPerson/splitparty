-- The cutover needs an empty effective legacy payment ledger. Keep history intact
-- and refuse to assign existing third-party payments to newly derived pairs.
ALTER TABLE payments ADD COLUMN settlement_model TEXT NOT NULL DEFAULT 'legacy_global'
  CHECK (settlement_model IN ('legacy_global', 'bilateral'))
  CONSTRAINT bilateral_cutover_requires_no_effective_legacy_payments
  CHECK (settlement_model = 'bilateral' OR cancelled_at IS NOT NULL);

-- Old Workers cannot write legacy recommendations after the cutover.
CREATE TRIGGER bilateral_payment_insert BEFORE INSERT ON payments
WHEN NEW.settlement_model <> 'bilateral' BEGIN
  SELECT RAISE(ABORT, 'bilateral_payment_required');
END;

CREATE TRIGGER payment_model_immutable BEFORE UPDATE OF settlement_model ON payments
WHEN NEW.settlement_model <> OLD.settlement_model BEGIN
  SELECT RAISE(ABORT, 'payment_history_immutable');
END;

-- Invalidate every pre-cutover quote, including version zero.
INSERT INTO payment_balance_versions (room_id, version) SELECT id, 1 FROM rooms WHERE true
  ON CONFLICT (room_id) DO UPDATE SET version = version + 1;
