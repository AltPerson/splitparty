import type { ParticipantName } from '../../domain/room-names'
import {
  isNameTaken, isRosterFull, isSessionLive, lifecycleChanged, memberships, openInvitation, sealedRound, sessionBindings,
} from '../room-store'
import type { InvitationCredential, Joined, Session } from '../room-store'

type ClaimStatus = { fresh: number; profile_id: string | null; claimed: number }

export async function invitationNameConflict(db: D1Database, credential: InvitationCredential, session: Session, normalized: string) {
  const row = await db.prepare(`SELECT p.display_name, CASE WHEN p.guest_id IS NULL THEN p.id END AS unclaimed_id, r.roster_version,
    ${sealedRound} AS finalized,
    p.membership_state = 'active' AS visible,
    EXISTS (SELECT 1 FROM participants AS member WHERE member.room_id = p.room_id AND member.guest_id = ?) AS joined
    FROM ${memberships} WHERE p.room_id = (${openInvitation(credential)}) AND p.normalized_name = ?
      AND NOT EXISTS (SELECT 1 FROM participants AS viewer WHERE viewer.room_id = p.room_id
        AND viewer.guest_id = ? AND viewer.membership_state <> 'active')`)
    .bind(session.guestId, credential.value, ...sessionBindings(session), normalized, session.guestId)
    .first<{ display_name: string; unclaimed_id: string | null; joined: number; visible: number; roster_version: number; finalized: number }>()
  // The room may have finalized since the conflicting insert. Only the current snapshot can offer a profile.
  return row?.finalized ? { finalized: true as const } : row
}

function alreadyInInvitedRoom(db: D1Database, credential: InvitationCredential, session: Session) {
  return db.prepare(`SELECT 1 FROM participants WHERE room_id=(${openInvitation(credential)})
    AND guest_id=? AND membership_state='active'`)
    .bind(credential.value, ...sessionBindings(session), session.guestId).first()
}

export async function resolveJoinConflict(
  db: D1Database, credential: InvitationCredential, session: Session, normalized: string, error: unknown,
) {
  // Full roster and duplicate name can overlap. Check membership before offering a profile.
  if (isRosterFull(error) && await alreadyInInvitedRoom(db, credential, session)) {
    return { code: 'already_joined' } as const
  }
  if (!isNameTaken(error)) return null
  const conflict = await invitationNameConflict(db, credential, session, normalized)
  if (!conflict) return await isSessionLive(db, session) ? null : { code: 'session_required' } as const
  if (conflict.finalized) return { code: 'profile_creation_finalized' } as const
  if (conflict.joined) return { code: 'already_joined' } as const
  if (!conflict.visible) return null

  const { display_name: displayName, unclaimed_id: id, roster_version: rosterVersion } = conflict
  const profile = id ? { displayName, id, claimed: false, rosterVersion } : { displayName, claimed: true }
  return { code: 'name_taken', profile } as const
}

export async function joinAsNew(db: D1Database, credential: InvitationCredential, session: Session, profile: ParticipantName, now: number) {
  const row = await db.prepare(`INSERT INTO participants (id, room_id, guest_id, display_name, normalized_name, created_at, claimed_at)
    SELECT ?, invited.id, ?, ?, ?, ?, ? FROM (${openInvitation(credential)}) AS invited
    WHERE NOT EXISTS (SELECT 1 FROM participants WHERE room_id = invited.id AND guest_id = ? AND membership_state <> 'active')
    RETURNING id, room_id`)
    .bind(crypto.randomUUID(), session.guestId, profile.display, profile.normalized, now, now, credential.value,
      ...sessionBindings(session), session.guestId).first<Joined>()
  return row ? { roomId: row.room_id, participantId: row.id } : null
}

type ProfileClaim = {
  db: D1Database
  credential: InvitationCredential
  participantId: string
  session: Session
  now: number
  rosterVersion: number | null
}

export async function claimProfile({ db, credential, participantId, session, now, rosterVersion }: ProfileClaim) {
  const invited = openInvitation(credential)
  const fresh = `COALESCE(r.roster_version = ?, NOT ${lifecycleChanged})`
  const [write, status] = await db.batch<Joined | ClaimStatus>([
    db.prepare(`UPDATE participants SET guest_id = ?, claimed_at = MAX(?, created_at)
      WHERE id = ? AND room_id = (${invited}) AND guest_id IS NULL AND membership_state = 'active'
        AND EXISTS (SELECT 1 FROM rooms AS r WHERE r.id = participants.room_id AND NOT ${sealedRound} AND ${fresh}) AND NOT EXISTS (
        SELECT 1 FROM participants AS previous WHERE previous.room_id = participants.room_id
          AND previous.guest_id = ? AND previous.membership_state <> 'active'
      ) RETURNING id, room_id`)
      .bind(session.guestId, now, participantId, credential.value, ...sessionBindings(session), rosterVersion, session.guestId),
    db.prepare(`SELECT ${fresh} AS fresh, p.id AS profile_id, p.guest_id IS NOT NULL AS claimed
      FROM rooms AS r LEFT JOIN participants AS p ON p.room_id = r.id AND p.id = ? WHERE r.id = (${invited}) AND NOT ${sealedRound}`)
      .bind(rosterVersion, participantId, credential.value, ...sessionBindings(session)),
  ])
  const claimed = write.results[0]
  if (claimed && 'room_id' in claimed) return { claimed: { roomId: claimed.room_id, participantId: claimed.id } }
  const current = status.results[0]
  if (current && 'fresh' in current) {
    if (current.claimed || current.fresh && current.profile_id) return { error: 'profile_unavailable' } as const
    if (!current.fresh) return { error: 'preview_changed' } as const
  }
  return null
}
