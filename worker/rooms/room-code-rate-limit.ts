async function consume(db: D1Database, bucket: number, windowStart: number, limit: number) {
  return db.prepare(`INSERT INTO room_code_rate_limits (bucket, window_start, attempts) VALUES (?, ?, 1)
    ON CONFLICT(bucket) DO UPDATE SET window_start = excluded.window_start,
      attempts = CASE WHEN window_start < excluded.window_start THEN 1 ELSE attempts + 1 END
    WHERE window_start < excluded.window_start OR (window_start = excluded.window_start AND attempts < ?)
    RETURNING bucket`).bind(bucket, windowStart, limit).first()
}

export async function roomCodeRetryAfter(db: D1Database, actor: string, now: number) {
  const hash = new DataView(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(actor)))
  const windowStart = now - now % 60
  const guestAllowed = await consume(db, hash.getUint16(0) & 4095, windowStart, 12)
  const allowed = guestAllowed && await consume(db, -1, windowStart, 240)
  return allowed ? null : 60 - now % 60
}
