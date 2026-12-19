import type { ParticipantName } from '../../domain/room-names'
import { memberships, ordinaryMember, sessionBindings } from '../room-store'
import type { Session } from '../room-store'

export function addUnclaimed(db: D1Database, id: string, session: Session, profile: ParticipantName, now: number, generation: number) {
  return db.prepare(`INSERT INTO participants (id, room_id, display_name, normalized_name, created_at)
    SELECT ?, r.id, ?, ?, ? FROM ${memberships} WHERE r.id = ? AND r.closed_at IS NULL
      AND ${ordinaryMember} AND p.membership_version = ?
    RETURNING id`).bind(crypto.randomUUID(), profile.display, profile.normalized, now, id, session.guestId,
      ...sessionBindings(session), generation).first<{ id: string }>()
}

export type MembershipAction = 'leave' | 'kick' | 'grant' | 'revoke'
export function changeMembership(
  db: D1Database, room: string, session: Session, action: MembershipAction,
  actorVersion: number, rosterVersion: number, subjectId: string | null, subjectVersion: number,
) {
  const organizer = 'r.organizer_guest_id = p.guest_id'
  const filter = {
    leave: `NOT (${organizer}) AND subject.id = p.id AND subject.membership_state = 'active'`,
    kick: `${organizer} AND subject.id <> p.id AND subject.membership_state = 'active'`,
    grant: "subject.membership_state = 'kicked' AND subject.return_granted_by IS NULL",
    revoke: `subject.membership_state = 'kicked' AND subject.return_granted_by IS NOT NULL
      AND (${organizer} OR subject.return_granted_by = p.id)`,
  }[action]
  const next = { leave: "'left'", kick: "'kicked'", grant: "'kicked'", revoke: "'kicked'" }[action]
  const actor = `SELECT p.id FROM ${memberships}
    WHERE r.id = subject.room_id AND ${ordinaryMember} AND p.membership_version = ? AND r.roster_version = ?
      ${action === 'leave' ? '' : 'AND r.closed_at IS NULL'} AND ${filter}`
  return db.prepare(`UPDATE participants AS subject
    SET membership_state = ${next}, membership_version = membership_version + 1,
      lifecycle_actor_id = (${actor}), return_granted_by = ${action === 'grant' ? `(${actor})` : 'NULL'}
    WHERE subject.room_id = ? AND (? IS NULL OR subject.id = ?) AND subject.guest_id IS NOT NULL
      AND subject.membership_version = ? AND EXISTS (${actor}) RETURNING id`)
    .bind(...Array.from({ length: action === 'grant' ? 2 : 1 }, () =>
      [session.guestId, ...sessionBindings(session), actorVersion, rosterVersion]).flat(),
      room, subjectId, subjectId, subjectVersion, session.guestId, ...sessionBindings(session), actorVersion, rosterVersion)
    .first<{ id: string }>()
}
