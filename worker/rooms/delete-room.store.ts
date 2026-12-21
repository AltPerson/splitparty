import { cleanupExpiredRooms } from '../cleanup/room-cleanup'
import { isSessionLive, liveRoom, liveSession, roomAccess, sessionBindings } from './room-store'
import type { Membership, Session } from './room-store'

export async function deletionState(db: D1Database, id: string, session: Session) {
  const row = await db.prepare(`SELECT r.organizer_guest_id, (${liveRoom}) AS available
    FROM rooms AS r WHERE r.id = ? AND EXISTS (${liveSession})`)
    .bind(id, ...sessionBindings(session)).first<{ organizer_guest_id: string; available: number }>()
  // A session lost during the read must not look like a completed purge.
  if (!await isSessionLive(db, session)) return 'session_required'
  if (!row) return 'gone'
  if (row.organizer_guest_id !== session.guestId) return 'room_not_found'
  return row.available ? 'available' : 'pending'
}

function markRoomDeleted(db: D1Database, id: string, session: Session, now: number) {
  return db.prepare(`UPDATE rooms SET deleted_at = MAX(?, created_at)
    WHERE id = ? AND organizer_guest_id = ? AND deleted_at IS NULL AND expires_at > unixepoch() AND EXISTS (${liveSession})
    RETURNING deleted_at`).bind(now, id, session.guestId, ...sessionBindings(session)).first<{ deleted_at: number }>()
}

function deletionPending(db: D1Database, id: string, session: Session) {
  return db.prepare(`SELECT deleted_at FROM rooms WHERE id=? AND deleted_at IS NOT NULL
    AND organizer_guest_id=? AND EXISTS (${liveSession})`)
    .bind(id, session.guestId, ...sessionBindings(session)).first<{ deleted_at: number }>()
}

type DeletionOutcome = 'accepted' | 'session_required' | 'room_not_found' | 'organizer_required'

export async function beginRoomDeletion(db: D1Database, id: string, session: Session, now: number): Promise<DeletionOutcome> {
  const member = await roomAccess(db, id, session).first<Membership>()
  if (member && !member.is_organizer) return 'organizer_required'
  if (member && await markRoomDeleted(db, id, session, now)) return 'accepted'

  // A committed deletion hides membership. Only its organizer can resume cleanup.
  if (await deletionPending(db, id, session)) return 'accepted'
  return await isSessionLive(db, session) ? 'room_not_found' : 'session_required'
}

export async function purgeDeletedRoom(db: D1Database, id: string) {
  try {
    await cleanupExpiredRooms(db, id)
    const remaining = await db.prepare('SELECT 1 FROM rooms WHERE id=?').bind(id).first()
    return remaining ? 'pending' : 'gone'
  } catch {
    // Deletion committed. A status read or scheduled cleanup can confirm the purge later.
    return 'pending'
  }
}
