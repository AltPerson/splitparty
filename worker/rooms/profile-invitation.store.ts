import { invitationPageSize } from '../../domain/invitation-preview'
import {
  isSessionLive, liveRoom, liveSession, memberships, membershipScope, roomAccess,
  sealedRound, sessionBindings, settlementComplete,
} from '../room-store'
import type { Joined, Session } from '../room-store'

export function issueProfileInvite(db: D1Database, room: string, id: string, session: Session, hash: string) {
  const member = membershipScope(room, session)
  return db.prepare(`UPDATE participants SET profile_invite_hash = ?
    WHERE id = ? AND room_id = ? AND guest_id IS NULL AND membership_state = 'active'
      AND EXISTS (${member.sql})
      AND EXISTS (SELECT 1 FROM rooms r WHERE r.id = participants.room_id AND r.closed_at IS NULL AND ${sealedRound})
    RETURNING id`).bind(hash, id, room, ...member.values).first<{ id: string }>()
}

export async function profileInviteRefusal(db: D1Database, room: string, session: Session) {
  if (await roomAccess(db, room, session).first()) return 'profile_invite_unavailable'
  return await isSessionLive(db, session) ? 'room_not_found' : 'session_required'
}

const eligibleProfileInvite = `p.profile_invite_hash = ? AND p.guest_id IS NULL AND p.membership_state = 'active'
  AND r.closed_at IS NULL AND ${liveRoom} AND ${sealedRound} AND EXISTS (${liveSession})
  AND NOT EXISTS (SELECT 1 FROM participants member WHERE member.room_id = r.id AND member.guest_id = ?)`

export async function previewProfileInvite(db: D1Database, hash: string, session: Session) {
  const activeMembers = "FROM participants WHERE room_id = r.id AND membership_state = 'active' AND guest_id IS NOT NULL"
  const row = await db.prepare(`SELECT r.id AS room_id, r.name, p.id, p.display_name,
    ${settlementComplete} AS finalized,
    (SELECT count(*) ${activeMembers}) AS claimed_count,
    (SELECT json_group_array(display_name) FROM (
      SELECT display_name ${activeMembers} ORDER BY created_at, id LIMIT ${invitationPageSize}
    )) AS claimed_names
    FROM ${memberships} WHERE ${eligibleProfileInvite}`)
    .bind(hash, ...sessionBindings(session), session.guestId)
    .first<{ room_id: string; name: string; id: string; display_name: string; finalized: number; claimed_count: number; claimed_names: string }>()
  if (!row) return null
  return {
    room: { id: row.room_id, name: row.name },
    finalized: Boolean(row.finalized),
    profile: { id: row.id, displayName: row.display_name },
    claimedCount: row.claimed_count,
    claimedDisplayNames: JSON.parse(row.claimed_names),
  }
}

export async function redeemProfileInvite(db: D1Database, hash: string, session: Session, now: number) {
  const joined = await db.prepare(`UPDATE participants SET guest_id = ?, claimed_at = MAX(?, created_at), profile_invite_hash = NULL
    WHERE id = (SELECT p.id FROM ${memberships} WHERE ${eligibleProfileInvite})
    RETURNING id, room_id`)
    .bind(session.guestId, now, hash, ...sessionBindings(session), session.guestId).first<Joined>()
  return joined ? { roomId: joined.room_id, participantId: joined.id } : null
}
