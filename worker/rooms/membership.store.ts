import type { ParticipantName } from '../../domain/room-names'
import { isSessionLive, memberships, ordinaryMember, roomAccess, sessionBindings } from '../room-store'
import type { MemberIntent, Membership, Session } from '../room-store'

export function addUnclaimed(db: D1Database, id: string, session: Session, profile: ParticipantName, now: number, generation: number) {
  return db.prepare(`INSERT INTO participants (id, room_id, display_name, normalized_name, created_at)
    SELECT ?, r.id, ?, ?, ? FROM ${memberships} WHERE r.id = ? AND r.closed_at IS NULL
      AND ${ordinaryMember} AND p.membership_version = ?
    RETURNING id`).bind(crypto.randomUUID(), profile.display, profile.normalized, now, id, session.guestId,
      ...sessionBindings(session), generation).first<{ id: string }>()
}

export type MembershipChange = MemberIntent & (
  | { action: 'leave' }
  | { action: 'kick' | 'grant' | 'revoke'; subjectId: string; subjectVersion: number }
)

export function changeMembership(db: D1Database, room: string, session: Session, change: MembershipChange) {
  const { action, actorVersion, rosterVersion } = change
  const subjectId = action === 'leave' ? null : change.subjectId
  const subjectVersion = action === 'leave' ? actorVersion : change.subjectVersion
  const organizer = 'r.organizer_guest_id = p.guest_id'
  const filter = {
    leave: `NOT (${organizer}) AND subject.id = p.id AND subject.membership_state = 'active'`,
    kick: `${organizer} AND subject.id <> p.id AND subject.membership_state = 'active'`,
    grant: "subject.membership_state = 'kicked' AND subject.return_granted_by IS NULL",
    revoke: `subject.membership_state = 'kicked' AND subject.return_granted_by IS NOT NULL
      AND (${organizer} OR subject.return_granted_by = p.id)`,
  }[action]
  const next = action === 'leave' ? "'left'" : "'kicked'"
  const actor = `SELECT p.id FROM ${memberships}
    WHERE r.id = subject.room_id AND ${ordinaryMember} AND p.membership_version = ? AND r.roster_version = ?
      ${action === 'leave' ? '' : 'AND r.closed_at IS NULL'} AND ${filter}`
  const actorBindings = [session.guestId, ...sessionBindings(session), actorVersion, rosterVersion]
  const grantBindings = action === 'grant' ? actorBindings : []
  return db.prepare(`UPDATE participants AS subject
    SET membership_state = ${next}, membership_version = membership_version + 1,
      lifecycle_actor_id = (${actor}), return_granted_by = ${action === 'grant' ? `(${actor})` : 'NULL'}
    WHERE subject.room_id = ? AND (? IS NULL OR subject.id = ?) AND subject.guest_id IS NOT NULL
      AND subject.membership_version = ? AND EXISTS (${actor}) RETURNING id`)
    .bind(...actorBindings, ...grantBindings, room, subjectId, subjectId, subjectVersion, ...actorBindings)
    .first<{ id: string }>()
}

export type MemberWrite = 'participants' | 'membership' | 'invitation'

export async function memberWriteFailure(db: D1Database, room: string, session: Session, action: MemberWrite) {
  const member = await roomAccess(db, room, session).first<Membership>()
  if (!member) return await isSessionLive(db, session) ? 'room_not_found' : 'session_required'
  // Membership refusals report stale intent even in a closed room.
  if (action === 'membership') return 'membership_changed'
  return member.closed_at !== null ? 'room_closed' : 'room_operation_failed'
}
