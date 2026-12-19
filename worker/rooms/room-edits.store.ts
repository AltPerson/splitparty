import type { ParticipantName } from '../../domain/room-names'
import { membershipScope } from '../room-store'
import type { MemberIntent, Session } from '../room-store'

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
