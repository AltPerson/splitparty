import { advanceRetentionCursor, retentionRange } from './retention-cursor'
import { retentionGraceSeconds } from './retention-policy'

const table = 'guests'
const unreferenced = `
  NOT EXISTS (SELECT 1 FROM rooms WHERE organizer_guest_id = guests.id)
  AND NOT EXISTS (SELECT 1 FROM participants WHERE guest_id = guests.id)
  AND NOT EXISTS (SELECT 1 FROM guest_sessions WHERE guest_id = guests.id)
  AND NOT EXISTS (SELECT 1 FROM recovery_tokens WHERE guest_id = guests.id)
  AND NOT EXISTS (SELECT 1 FROM settlement_rounds WHERE finalizer_guest_id = guests.id)
  AND NOT EXISTS (SELECT 1 FROM settlement_audit WHERE actor_guest_id = guests.id)
  AND NOT EXISTS (SELECT 1 FROM room_creator_cooldowns WHERE guest_id = guests.id)
  AND NOT EXISTS (SELECT 1 FROM foreign_room_holds WHERE guest_id = guests.id)`

export async function cleanupOrphanGuests(db: D1Database) {
  const range = retentionRange(table)
  // All semantic guards are rechecked inside the DELETE transaction. The
  // only cascade here removes the observation marker, never business data.
  const [, , , deleted] = await db.batch([
    advanceRetentionCursor(db, table),
    db.prepare(`DELETE FROM orphan_guest_candidates WHERE guest_id IN (
      SELECT id FROM guests WHERE ${range} AND NOT (${unreferenced})
    )`).bind(table),
    db.prepare(`INSERT INTO orphan_guest_candidates (guest_id, observed_at)
      SELECT id, unixepoch() FROM guests WHERE ${range} AND ${unreferenced}
      ON CONFLICT(guest_id) DO NOTHING`).bind(table),
    db.prepare(`DELETE FROM guests WHERE ${range} AND ${unreferenced}
      AND EXISTS (SELECT 1 FROM orphan_guest_candidates WHERE guest_id = guests.id
        AND observed_at <= unixepoch() - ?2) RETURNING 1`).bind(table, retentionGraceSeconds),
  ])
  return { guests: deleted.results.length }
}
