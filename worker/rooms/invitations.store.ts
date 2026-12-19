import { invitationPageSize } from '../../domain/invitation-preview'
import type { InvitationPage } from '../../domain/invitation-preview'
import { lifecycleChanged, liveRoom, liveSession, openInvitation, sealedRound, sessionBindings, withRoomCode } from '../room-store'
import type { Invitation, InvitationCredential, Session } from '../room-store'

export async function memberInvitation(db: D1Database, id: string, session: Session): Promise<Invitation | null> {
  const activeMember = `SELECT r.id FROM rooms AS r WHERE r.id = ? AND r.closed_at IS NULL AND ${liveRoom}
    AND EXISTS (SELECT 1 FROM participants AS p WHERE p.room_id = r.id AND p.guest_id = ? AND p.membership_state = 'active')
    AND EXISTS (${liveSession})`
  const scope = [id, session.guestId, ...sessionBindings(session)]
  const read = () => db.prepare(`SELECT token, join_code FROM room_invitations
    WHERE room_id = (${activeMember})`).bind(...scope).first<{ token: string; join_code: string | null }>()
  const existing = await read()
  if (!existing) return null
  if (existing.join_code !== null) return { token: existing.token, join_code: existing.join_code }

  const assigned = await withRoomCode((code) => db.prepare(`UPDATE room_invitations SET join_code = ?
    WHERE join_code IS NULL AND room_id = (${activeMember})
    RETURNING token, join_code`).bind(code, ...scope).first<Invitation>())
  if (assigned) return assigned
  // Another member may have filled the missing code first. Recheck access before returning it.
  const current = await read()
  return current?.join_code ? { token: current.token, join_code: current.join_code } : null
}

export function invitePreview(db: D1Database, credential: InvitationCredential, session: Session, page: InvitationPage | null) {
  const projections = [
    { group: 'claimed', filter: 'IS NOT NULL', fields: 'display_name', value: 'display_name' },
    { group: 'unclaimed', filter: 'IS NULL', fields: 'id, display_name', value: "json_object('id', id, 'displayName', display_name)" },
  ].filter(({ group }) => !page || group === page.group)
  const query = projections.map(({ group, filter, fields, value }) => `
    CASE WHEN fresh AND (NOT finalized OR active_member) THEN (SELECT json_group_array(${value}) FROM (
      SELECT ${fields} FROM participants WHERE room_id = snapshot.id AND guest_id ${filter} AND membership_state = 'active'
      ORDER BY created_at, id LIMIT ${invitationPageSize} OFFSET ?
    )) END AS ${group}_json`)
  return db.prepare(`WITH snapshot AS (
    SELECT r.id, r.name, r.roster_version, ${lifecycleChanged} AS lifecycle_changed,
      coalesce(max(p.guest_id=?),0) AS active_member,
      ${sealedRound} AS finalized,
      count(p.id) AS total, count(p.guest_id) AS claimed,
      (SELECT count(*) FROM participants WHERE room_id = r.id) AS retained
    FROM rooms AS r LEFT JOIN participants AS p ON p.room_id = r.id AND p.membership_state = 'active'
    WHERE r.id = (${openInvitation(credential)}) AND NOT EXISTS (
      SELECT 1 FROM participants AS viewer WHERE viewer.room_id = r.id
        AND viewer.guest_id = ? AND viewer.membership_state <> 'active'
    ) GROUP BY r.id
  ), checked AS (
    SELECT *, (? IS NULL OR (total = ? AND claimed = ? AND
      COALESCE(? = roster_version, NOT lifecycle_changed))) AS fresh FROM snapshot
  )
  SELECT id, name, roster_version, total, claimed, retained, fresh, active_member, finalized,
    ${query.join(', ')} FROM checked AS snapshot`)
    .bind(session.guestId, credential.value, ...sessionBindings(session), session.guestId, page?.participantCount ?? null,
      page?.participantCount ?? null, page?.claimedCount ?? null, page?.rosterVersion ?? null, ...query.map(() => page?.offset ?? 0))
    .all<{ id: string; name: string; roster_version: number; total: number; claimed: number; retained: number; fresh: number; finalized: number; active_member: number; claimed_json?: string; unclaimed_json?: string }>()
}
