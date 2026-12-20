const children = [
  ['expense_participant_refs', 'room_id, participant_id, expense_id', true],
  ['settlement_audit', 'room_id, round_id', true],
  ['expenses', 'id', false],
  ['settlement_rounds', 'id', false],
  ['calculation_versions', 'room_id', true],
  ['room_lifecycle_audit', 'id', true],
  ['room_invitations', 'room_id', true],
  // Both participant delete triggers skip their updates for a leased, dead room.
  ['participants', 'id', true],
] as const

const sliceSize = 100
const maxSteps = 12
const leaseSeconds = 60
const ownedLease = 'SELECT 1 FROM room_cleanup WHERE room_id=? AND owner=? AND lease_until>unixepoch()'

type Claim = { room_id: string; stage: number }

async function claimDueRoom(db: D1Database, owner: string, room?: string) {
  return db.prepare(`INSERT INTO room_cleanup(room_id,owner,lease_until)
    SELECT r.id,?,unixepoch()+? FROM rooms r LEFT JOIN room_cleanup c ON c.room_id=r.id
    WHERE r.purge_at<=unixepoch() AND (c.room_id IS NULL OR c.lease_until<=unixepoch())
    ${room ? 'AND r.id=?' : ''} ORDER BY r.purge_at,r.id LIMIT 1
    ON CONFLICT(room_id) DO UPDATE SET owner=excluded.owner,lease_until=excluded.lease_until
    WHERE room_cleanup.lease_until<=unixepoch()
    RETURNING room_id,stage`).bind(owner,leaseSeconds,...(room ? [room] : [])).first<Claim>()
}

// Deleting a slice and advancing its durable stage must share one lease and transaction.
async function deleteChildSlice(db: D1Database, owner: string, id: string, child: typeof children[number]) {
  const [table, key, directCount] = child
  const keyExpr = key.includes(',') ? `(${key})` : key
  // Use metadata only where this fenced delete causes no other writes.
  const [deleted, advanced] = await db.batch([
    db.prepare(`DELETE FROM ${table} WHERE EXISTS (${ownedLease})
      AND ${keyExpr} IN (SELECT ${key} FROM ${table} WHERE room_id=? ORDER BY ${key} LIMIT ?)${directCount ? '' : ' RETURNING 1'}`)
      .bind(id,owner,id,sliceSize),
    db.prepare(`UPDATE room_cleanup SET stage=stage+1 WHERE room_id=? AND owner=? AND lease_until>unixepoch()
      AND NOT EXISTS (SELECT 1 FROM ${table} WHERE room_id=?)`).bind(id,owner,id),
  ])
  const removed = directCount ? deleted.meta.changes : deleted.results.length
  return { removed, advanced: advanced.meta.changes }
}

async function cleanupExpiredCounters(db: D1Database) {
  const counters = await db.batch([
    db.prepare(`DELETE FROM room_creation_days WHERE utc_day IN (
      SELECT utc_day FROM room_creation_days WHERE utc_day < unixepoch()/86400 - 1 ORDER BY utc_day LIMIT 7)`),
    db.prepare(`DELETE FROM room_creator_cooldowns WHERE guest_id IN (
      SELECT guest_id FROM room_creator_cooldowns WHERE expires_at<=unixepoch() ORDER BY expires_at,guest_id LIMIT 100)`),
    db.prepare(`DELETE FROM foreign_room_holds WHERE guest_id IN (
      SELECT guest_id FROM foreign_room_holds WHERE until_at<=unixepoch() ORDER BY until_at,guest_id LIMIT 100)`),
  ])
  return counters.reduce((total, { meta }) => total + meta.changes, 0)
}

export async function cleanupExpiredRooms(db: D1Database, room?: string) {
  const owner = crypto.randomUUID()
  let active: Claim | null = null
  const activity = { steps: 0, rooms: 0, children: 0, oldCounters: 0 }
  try {
    while (activity.steps < maxSteps) {
      active ??= await claimDueRoom(db, owner, room)
      if (!active) break
      activity.steps++
      const id = active.room_id
      const child = children[active.stage]
      if (!child) {
        const result = await db.prepare(`DELETE FROM rooms WHERE id=? AND purge_at<=unixepoch()
          AND EXISTS (${ownedLease}) RETURNING id`).bind(id,id,owner).all()
        activity.rooms += result.results.length
        if (result.results.length === 0) break
        active = null
      } else {
        const { removed, advanced } = await deleteChildSlice(db, owner, id, child)
        activity.children += removed
        if (removed === 0 && advanced === 0) break
        active.stage += advanced
      }
    }
    if (!room) activity.oldCounters = await cleanupExpiredCounters(db)
    return activity
  } finally {
    if (active) await db.prepare('UPDATE room_cleanup SET lease_until=unixepoch() WHERE room_id=? AND owner=?')
      .bind(active.room_id,owner).run()
  }
}
