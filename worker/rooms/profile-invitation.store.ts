import { invitationPageSize } from '../../domain/invitation-preview'
import {
  liveRoom, liveSession, memberships, membershipScope, sealedRound, sessionBindings, settlementComplete,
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

const eligibleProfileInvite = `p.profile_invite_hash = ? AND p.guest_id IS NULL AND p.membership_state = 'active'
  AND r.closed_at IS NULL AND ${liveRoom} AND ${sealedRound} AND EXISTS (${liveSession})
  AND NOT EXISTS (SELECT 1 FROM participants member WHERE member.room_id = r.id AND member.guest_id = ?)`

export function previewProfileInvite(db: D1Database, hash: string, session: Session) {
  const activeMembers = "FROM participants WHERE room_id = r.id AND membership_state = 'active' AND guest_id IS NOT NULL"
  return db.prepare(`SELECT r.id AS room_id, r.name, p.id, p.display_name,
    ${settlementComplete} AS finalized,
    (SELECT count(*) ${activeMembers}) AS claimed_count,
    (SELECT json_group_array(display_name) FROM (
      SELECT display_name ${activeMembers} ORDER BY created_at, id LIMIT ${invitationPageSize}
    )) AS claimed_names
    FROM ${memberships} WHERE ${eligibleProfileInvite}`)
    .bind(hash, ...sessionBindings(session), session.guestId)
    .first<{ room_id: string; name: string; id: string; display_name: string; finalized: number; claimed_count: number; claimed_names: string }>()
}

export function redeemProfileInvite(db: D1Database, hash: string, session: Session, now: number) {
  return db.prepare(`UPDATE participants SET guest_id = ?, claimed_at = MAX(?, created_at), profile_invite_hash = NULL
    WHERE id = (SELECT p.id FROM ${memberships} WHERE ${eligibleProfileInvite})
    RETURNING id, room_id`)
    .bind(session.guestId, now, hash, ...sessionBindings(session), session.guestId).first<Joined>()
}
