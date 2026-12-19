import type { ParticipantName } from '../../domain/room-names'
import { isSessionLive, membershipScope, roomAccess } from '../room-store'
import type { MemberIntent, Membership, Session } from '../room-store'

export function removeProfile(db: D1Database, room: string, id: string, session: Session, intent: MemberIntent) {
  const actor = membershipScope(room, session, { intent })
  return db.prepare(`DELETE FROM participants WHERE room_id = ? AND id = ? AND guest_id IS NULL
    AND EXISTS (${actor.sql}) AND EXISTS (SELECT 1 FROM rooms WHERE id = ? AND closed_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM expense_participant_refs WHERE room_id = ? AND participant_id = ?)
    RETURNING id`).bind(room, id, ...actor.values, room, room, id).first<{ id: string }>()
}

export function renameProfile(db: D1Database, room: string, id: string, session: Session, intent: MemberIntent, profile: ParticipantName) {
  const actor = membershipScope(room, session, { intent })
  return db.prepare(`UPDATE participants SET display_name = ?, normalized_name = ? WHERE room_id = ? AND id = ? AND guest_id IS NULL
    AND EXISTS (${actor.sql}) AND EXISTS (SELECT 1 FROM rooms WHERE id = ? AND closed_at IS NULL)
    RETURNING id, display_name`).bind(profile.display, profile.normalized, room, id, ...actor.values, room)
    .first<{ id: string; display_name: string }>()
}

export function renameRoom(db: D1Database, room: string, session: Session, name: string, actorVersion: number, nameRevision: number) {
  const actor = membershipScope(room, session)
  return db.prepare(`UPDATE rooms SET name = ?, name_revision = name_revision + 1
    WHERE id = ? AND name_revision = ? AND closed_at IS NULL
      AND EXISTS (SELECT 1 FROM participants WHERE id = (${actor.sql}) AND membership_version = ?)
    RETURNING name`).bind(name, room, nameRevision, ...actor.values, actorVersion).first<{ name: string }>()
}

type EditAttempt =
  | { action: 'rename'; actorVersion: number }
  | ({ action: 'rename-profile' | 'remove-profile' } & MemberIntent)

export async function editConflict(db: D1Database, room: string, session: Session, attempt: EditAttempt) {
  const current = await roomAccess(db, room, session).first<Membership>()
  if (!current) return await isSessionLive(db, session) ? 'room_not_found' : 'session_required'
  if (current.closed_at !== null) return 'room_closed'
  if (current.membership_version !== attempt.actorVersion) return 'membership_changed'
  if (attempt.action === 'rename') return 'room_name_changed'
  if (current.roster_version !== attempt.rosterVersion) return 'membership_changed'
  return attempt.action === 'rename-profile' ? 'profile_rename_unavailable' : 'profile_removal_unavailable'
}
