ALTER TABLE rooms ADD COLUMN currency TEXT NOT NULL DEFAULT 'UAH'
  CHECK (currency IN ('UAH', 'EUR', 'USD', 'PLN'));

CREATE TRIGGER rooms_currency_immutable
BEFORE UPDATE OF currency ON rooms
WHEN NEW.currency <> OLD.currency
BEGIN
  SELECT RAISE(ABORT, 'room_currency_immutable');
END;
