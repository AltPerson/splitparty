import {
  activeRosterPreview, liveSession, memberships, openInvitation, openInvitingRoom,
  returnableMembership, sessionBindings, settlementComplete,
} from '../room-store'
import type { InvitationCredential, Joined, Session } from '../room-store'

export type ReturnTarget = InvitationCredential | { kind: 'roomId'; value: string }

function openReturnRoom(target: ReturnTarget) {
  return target.kind === 'roomId'
    ? `SELECT r.id FROM rooms r WHERE r.id = ? AND ${openInvitingRoom} AND EXISTS (${liveSession})`
    : openInvitation(target)
}

export function invitationReturn(db: D1Database, target: ReturnTarget, session: Session, includeRoomSummary: boolean) {
  return db.prepare(`SELECT p.id, r.id AS room_id, r.name, p.display_name, p.membership_version, r.roster_version,
      ${includeRoomSummary ? `
        (SELECT count(*) FROM participants WHERE room_id=r.id AND membership_state='active') AS participant_count,
        ${activeRosterPreview} AS participant_preview,
        ${settlementComplete} AS finalized,` : ''}
      ${returnableMembership} AS allowed
    FROM ${memberships} WHERE r.id = (${openReturnRoom(target)}) AND p.guest_id = ? AND p.membership_state <> 'active'`)
    .bind(target.value, ...sessionBindings(session), session.guestId)
    .first<{ id: string; room_id: string; name: string; display_name: string; membership_version: number; roster_version: number; allowed: number;
      participant_count?: number; participant_preview?: string; finalized?: number }>()
}

export function restoreMembership(
  db: D1Database, target: ReturnTarget, session: Session, generation: number, roster: number,
) {
  return db.prepare(`UPDATE participants SET membership_state = 'active', return_granted_by = NULL,
    membership_version = membership_version + 1, lifecycle_actor_id = id
    WHERE room_id = (${openReturnRoom(target)}) AND guest_id = ? AND membership_version = ?
      AND room_id IN (SELECT id FROM rooms WHERE roster_version = ?)
      AND ${returnableMembership}
    RETURNING id, room_id`)
    .bind(target.value, ...sessionBindings(session), session.guestId, generation, roster).first<Joined>()
}
