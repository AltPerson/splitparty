export const roomSubscriberLimit = 30

export type RoomSyncState = { revision: number; expiresAt: number }
export type RoomSubscriber = { hash: string; guestId: string }
export type AuthorizedRoomSubscriber = RoomSubscriber & { expiresAt: number }

// Internal reconciliation reads never renew sessions or extend a room's life.
export function getRoomSync(db: D1Database, roomId: string): Promise<RoomSyncState | null> {
  return db.prepare(`SELECT sync_revision AS revision, expires_at AS expiresAt FROM rooms
    WHERE id = ? AND deleted_at IS NULL AND expires_at > unixepoch()`)
    .bind(roomId).first<RoomSyncState>()
}

export async function validateRoomSubscribers(
  db: D1Database, roomId: string, identities: readonly RoomSubscriber[],
): Promise<AuthorizedRoomSubscriber[]> {
  if (identities.length > roomSubscriberLimit) throw new Error('Room subscriber limit exceeded')
  const distinct = [...new Map(identities.map(identity =>
    [JSON.stringify([identity.hash, identity.guestId]), identity])).values()]
  if (!distinct.length) return []
  // At most 61 bindings, below D1's statement parameter limit. Session lookup is
  // keyed; membership uses the existing unique (room_id, guest_id) index.
  const values = distinct.map(() => '(?, ?)').join(', ')
  const result = await db.prepare(`WITH subscribers(hash, guest_id) AS (VALUES ${values})
    SELECT s.token_hash AS hash, s.guest_id AS guestId,
      min(r.expires_at, s.idle_expires_at, s.absolute_expires_at) AS expiresAt
    FROM subscribers AS requested
    JOIN guest_sessions AS s ON s.token_hash = requested.hash AND s.guest_id = requested.guest_id
    JOIN participants AS p ON p.guest_id = s.guest_id AND p.room_id = ?
    JOIN rooms AS r ON r.id = p.room_id
    WHERE s.revoked_at IS NULL AND s.idle_expires_at > unixepoch() AND s.absolute_expires_at > unixepoch()
      AND p.membership_state = 'active' AND r.deleted_at IS NULL AND r.expires_at > unixepoch()`)
    .bind(...distinct.flatMap(identity => [identity.hash, identity.guestId]), roomId)
    .all<AuthorizedRoomSubscriber>()
  return result.results
}
