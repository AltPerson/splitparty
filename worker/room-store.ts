import { generateRoomCode } from '../domain/room-codes'
import type { ParticipantName } from '../domain/room-names'
import { invitationPageSize } from '../domain/invitation-preview'
import type { InvitationPage } from '../domain/invitation-preview'
import { apiError } from './http-security'
import { defaultRoomCurrency } from '../domain/room-currency'
import type { RoomCurrency } from '../domain/room-currency'
import { activeSession } from './retention-policy'

type Room = { id: string; name: string; currency: RoomCurrency; name_revision: number; created_at: number; closed_at: number | null }
export type Membership = Room & { participant_id: string; is_organizer: number; membership_version: number; roster_version: number
  membership_state: 'active' | 'left' | 'kicked'; can_delete: number; first_used_at: number | null }
type Profile = { profile_id: string; display_name: string; claimed: number; profile_state: string; profile_version: number; can_revoke: number; can_remove: number }
type Joined = { id: string; room_id: string }
type ClaimStatus = { fresh: number; profile_id: string | null; claimed: number }
type Invitation = { token: string; join_code: string }
export type InvitationCredential = { kind: 'token' | 'code'; value: string }
type ReturnTarget = InvitationCredential | { kind: 'roomId'; value: string }
export type Session = { guestId: string; hash: string }
export type MemberIntent = { actorVersion: number; rosterVersion: number }
export type FinancialMembership = Membership & { lifecycle_changed: number }

export const liveSession = `SELECT 1 FROM guest_sessions WHERE token_hash = ? AND guest_id = ? AND ${activeSession('guest_sessions')}`
export const sessionBindings = (session: Session) => [session.hash, session.guestId] as const

export function invitationSessionIsLive(db: D1Database, session: Session) {
  return db.prepare(liveSession).bind(...sessionBindings(session)).first()
}

const membershipColumns = `r.id, r.name, r.currency, r.name_revision, r.created_at, r.closed_at,
  p.id AS participant_id, (r.organizer_guest_id = p.guest_id) AS is_organizer, p.membership_state, p.membership_version, r.roster_version,
  (r.organizer_guest_id = p.guest_id) AS can_delete, r.first_used_at`
const memberships = 'participants AS p JOIN rooms AS r ON r.id = p.room_id'
export const liveRoom = 'r.deleted_at IS NULL AND r.expires_at > unixepoch()'
const sealedRound = 'EXISTS (SELECT 1 FROM settlement_rounds WHERE room_id = r.id AND sealed = 1)'
const ordinaryMember = `p.membership_state = 'active' AND ${liveRoom} AND p.guest_id = ?
  AND EXISTS (${liveSession})`
const lifecycleChanged = `(r.free_profile_changed OR EXISTS (
  SELECT 1 FROM room_lifecycle_audit a WHERE a.room_id = r.id AND a.subject_id IS NOT NULL
))`
export function roomAccess(db: D1Database, id: string, session: Session, personal = false) {
  return db.prepare(`SELECT ${membershipColumns}, r.organizer_guest_id,
    ${lifecycleChanged} AS lifecycle_changed
    FROM ${memberships}
    WHERE r.id = ? AND ${liveRoom} AND p.guest_id = ?
      AND EXISTS (${liveSession}) ${personal ? '' : "AND p.membership_state = 'active'"}`)
    .bind(id, session.guestId, ...sessionBindings(session))
}

export function membershipScope(room: string, session: Session, options: { personal?: boolean; intent?: MemberIntent; organizer?: boolean } = {}) {
  return {
    sql: `SELECT p.id FROM ${memberships} WHERE r.id = ? AND ${liveRoom} AND p.guest_id = ?
      AND EXISTS (${liveSession}) ${options.personal ? '' : "AND p.membership_state = 'active'"}
      ${options.organizer ? 'AND r.organizer_guest_id = p.guest_id' : ''}
      ${options.intent ? 'AND p.membership_version = ? AND r.roster_version = ?' : ''}`,
    values: [room, session.guestId, ...sessionBindings(session),
      ...(options.intent ? [options.intent.actorVersion, options.intent.rosterVersion] : [])],
  }
}

export function financialIntent(request: Request, member: FinancialMembership): MemberIntent | Response {
  const actor = request.headers.get('X-Membership-Version')
  const roster = request.headers.get('X-Roster-Version')
  if ([actor, roster].some((value) => value !== null && (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))))) {
    return apiError(400, 'invalid_body')
  }
  if (actor === null && roster === null && !member.lifecycle_changed && member.membership_version === 0) {
    return { actorVersion: 0, rosterVersion: member.roster_version }
  }
  if (actor === null || roster === null || Number(actor) !== member.membership_version || Number(roster) !== member.roster_version) {
    return apiError(409, 'membership_changed')
  }
  return { actorVersion: Number(actor), rosterVersion: Number(roster) }
}

export async function memberRows<T>(db: D1Database, scope: ReturnType<typeof membershipScope>, query: D1PreparedStatement) {
  const [membership, rows] = await db.batch([db.prepare(scope.sql).bind(...scope.values), query])
  return membership.results.length ? rows.results as T[] : null
}
function openInvitation(credential: InvitationCredential) {
  const column = credential.kind === 'code' ? 'join_code' : 'token'
  return `SELECT r.id FROM room_invitations AS i JOIN rooms AS r ON r.id = i.room_id
    WHERE i.${column} = ? AND r.closed_at IS NULL AND ${liveRoom} AND EXISTS (${liveSession})`
}

async function withRoomCode<T>(write: (code: string) => Promise<T>) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write(generateRoomCode())
    } catch (error) {
      if (attempt === 4 || !(error instanceof Error)
        || !error.message.includes('UNIQUE constraint failed: room_invitations.join_code')) throw error
    }
  }
}

export function isRoomCreationCooldown(error: unknown) {
  return error instanceof Error && error.message.includes('room_day_used')
}

export async function createRoom(
  db: D1Database, session: Session, name: string, profile: ParticipantName, token: string, dailyLimit: number | null,
  currency: RoomCurrency = defaultRoomCurrency,
): Promise<(Membership & Invitation) | null> {
  const id = crypto.randomUUID()
  const participant = crypto.randomUUID()
  const saved = await withRoomCode(async (code) => {
    const [room] = await db.batch<{ created_at: number }>([
      db.prepare(`INSERT INTO rooms (id, organizer_guest_id, name, currency, created_at)
        SELECT ?, ?, ?, ?, unixepoch() WHERE EXISTS (${liveSession})
          AND (? IS NULL OR coalesce((SELECT successful_creations FROM room_creation_days
            WHERE utc_day = unixepoch() / 86400), 0) < ?)
        RETURNING created_at`)
        .bind(id, session.guestId, name, currency, ...sessionBindings(session), dailyLimit, dailyLimit),
      db.prepare(`INSERT INTO participants (id, room_id, guest_id, display_name, normalized_name, created_at, claimed_at)
        SELECT ?, id, ?, ?, ?, created_at, created_at FROM rooms WHERE id = ?`)
        .bind(participant, session.guestId, profile.display, profile.normalized, id),
      db.prepare(`INSERT INTO room_invitations (room_id, token, join_code)
        SELECT id, ?2, ?3 FROM rooms WHERE id = ?1`).bind(id, token, code),
    ])
    return room.results[0] ? { code, createdAt: room.results[0].created_at } : null
  })
  if (!saved) return null
  return { id, name, currency, name_revision: 0, created_at: saved.createdAt, closed_at: null, is_organizer: 1, participant_id: participant,
    membership_state: 'active', membership_version: 0, roster_version: 1, can_delete: 1, first_used_at: null, token, join_code: saved.code }
}

export async function roomAllowance(db: D1Database, session: Session) {
  const result = await db.prepare(`SELECT (SELECT expires_at FROM room_creator_cooldowns
    WHERE guest_id = ? AND expires_at > unixepoch()) AS resetAt
    WHERE EXISTS (${liveSession})`).bind(session.guestId,...sessionBindings(session)).first<{ resetAt: number | null }>()
  return result && { resetAt: result.resetAt, limit: 1, remaining: result.resetAt === null ? 1 : 0 }
}

export async function creationAvailability(db: D1Database, limit: number | null) {
  const state = await db.prepare(`SELECT unixepoch() AS now, coalesce((SELECT successful_creations
    FROM room_creation_days WHERE utc_day=unixepoch()/86400),0) AS used`).first<{ now: number; used: number }>()
  if (!state) throw new Error('Missing room creation state')
  return { available: limit === null || state.used < limit, resetAt: (Math.floor(state.now / 86400) + 1) * 86400,
    ...(limit === null ? {} : { limit, remaining: Math.max(0, limit - state.used) }) }
}

export const activeRosterPreview = `(SELECT json_group_array(display_name) FROM (
      SELECT display_name FROM participants WHERE room_id = r.id AND membership_state = 'active' ORDER BY created_at, id LIMIT 3
    ))`

// Only for display. Invitations and profile creation still lock at the first seal.
const hasPending = `EXISTS (SELECT 1 FROM expenses
  WHERE room_id = r.id AND deleted_at IS NULL AND settlement_round_id IS NULL)`
const settlementComplete = `${sealedRound} AND NOT ${hasPending}`

export function listRooms(db: D1Database, session: Session) {
  return db.prepare(`SELECT ${membershipColumns},
    ${settlementComplete} AS finalized,
    (SELECT count(*) FROM participants WHERE room_id = r.id AND membership_state = 'active') AS participant_count,
    ${activeRosterPreview} AS participant_preview
    FROM ${memberships} WHERE ${ordinaryMember} ORDER BY r.created_at DESC, r.id`)
    .bind(session.guestId, ...sessionBindings(session)).all<Membership & { finalized: number; participant_count: number; participant_preview: string }>()
}

// The full roster and the conditional expense read must use identical removal eligibility.
export const freeProfileRemovable = `r.closed_at IS NULL AND roster.guest_id IS NULL AND NOT EXISTS (
  SELECT 1 FROM expense_participant_refs WHERE room_id = r.id AND participant_id = roster.id
)`

export const finalizedExpenseCount = 'coalesce((SELECT finalized_count FROM calculation_versions WHERE room_id=?1), (SELECT count(*) FROM expenses WHERE room_id=?1 AND settlement_round_id IS NOT NULL))'

export function roomDetailsQuery(db: D1Database, id: string, session: Session, includeFinalizedCount = false) {
  return db.prepare(`SELECT ${membershipColumns}, ${includeFinalizedCount ? `${finalizedExpenseCount} AS finalized_count, ${hasPending} AS has_pending,` : ''}
      r.sync_revision, r.expense_additions, r.expense_edits, roster.id AS profile_id, roster.display_name,
      roster.guest_id IS NOT NULL AS claimed, roster.membership_state AS profile_state, roster.membership_version AS profile_version,
      roster.return_granted_by IS NOT NULL AS return_granted,
      (roster.return_granted_by IS NOT NULL AND (r.organizer_guest_id = p.guest_id OR roster.return_granted_by = p.id)) AS can_revoke,
      (${freeProfileRemovable}) AS can_remove
    FROM ${memberships} JOIN participants AS roster ON roster.room_id = r.id
    WHERE r.id = ?1 AND ${ordinaryMember} ORDER BY roster.created_at, roster.id`)
    .bind(id, session.guestId, ...sessionBindings(session))
}

export type RoomDetailRow = Membership & Profile & { finalized_count?: number; has_pending?: number; return_granted: number; sync_revision: number; expense_additions: number; expense_edits: number }

export function roomDetails(db: D1Database, id: string, session: Session, includeFinalizedCount = false) {
  return roomDetailsQuery(db, id, session, includeFinalizedCount).all<RoomDetailRow>()
}

// LEFT JOIN retains an authorized actor row even when nobody has departed.
export function expenseImpactRoster(db: D1Database, id: string, session: Session) {
  return db.prepare(`SELECT r.roster_version, former.id AS profile_id, former.display_name
    FROM ${memberships} LEFT JOIN participants AS former
      ON former.room_id=r.id AND former.membership_state<>'active'
    WHERE r.id=? AND ${ordinaryMember} ORDER BY former.created_at, former.id`)
    .bind(id, session.guestId, ...sessionBindings(session))
    .all<{ roster_version: number; profile_id: string | null; display_name: string | null }>()
}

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

export const returnableMembership = "(membership_state = 'left' OR (membership_state = 'kicked' AND return_granted_by IS NOT NULL))"
export const openInvitingRoom = `r.closed_at IS NULL AND ${liveRoom} AND EXISTS (SELECT 1 FROM room_invitations WHERE room_id = r.id)`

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

export function addUnclaimed(db: D1Database, id: string, session: Session, profile: ParticipantName, now: number, generation: number) {
  return db.prepare(`INSERT INTO participants (id, room_id, display_name, normalized_name, created_at)
    SELECT ?, r.id, ?, ?, ? FROM ${memberships} WHERE r.id = ? AND r.closed_at IS NULL
      AND ${ordinaryMember} AND p.membership_version = ?
    RETURNING id`).bind(crypto.randomUUID(), profile.display, profile.normalized, now, id, session.guestId,
      ...sessionBindings(session), generation).first<{ id: string }>()
}

export function alreadyInInvitedRoom(db: D1Database, credential: InvitationCredential, session: Session) {
  return db.prepare(`SELECT 1 FROM participants WHERE room_id=(${openInvitation(credential)})
    AND guest_id=? AND membership_state='active'`)
    .bind(credential.value, ...sessionBindings(session), session.guestId).first()
}

export function joinAsNew(db: D1Database, credential: InvitationCredential, session: Session, profile: ParticipantName, now: number) {
  return db.prepare(`INSERT INTO participants (id, room_id, guest_id, display_name, normalized_name, created_at, claimed_at)
    SELECT ?, invited.id, ?, ?, ?, ?, ? FROM (${openInvitation(credential)}) AS invited
    WHERE NOT EXISTS (SELECT 1 FROM participants WHERE room_id = invited.id AND guest_id = ? AND membership_state <> 'active')
    RETURNING id, room_id`)
    .bind(crypto.randomUUID(), session.guestId, profile.display, profile.normalized, now, now, credential.value,
      ...sessionBindings(session), session.guestId).first<Joined>()
}

export async function claimProfile(db: D1Database, credential: InvitationCredential, id: string, session: Session,
  now: number, rosterVersion: number | null) {
  const invited = openInvitation(credential)
  const fresh = `COALESCE(r.roster_version = ?, NOT ${lifecycleChanged})`
  const [write, status] = await db.batch<Joined | ClaimStatus>([
    db.prepare(`UPDATE participants SET guest_id = ?, claimed_at = MAX(?, created_at)
      WHERE id = ? AND room_id = (${invited}) AND guest_id IS NULL AND membership_state = 'active'
        AND EXISTS (SELECT 1 FROM rooms AS r WHERE r.id = participants.room_id AND NOT ${sealedRound} AND ${fresh}) AND NOT EXISTS (
        SELECT 1 FROM participants AS previous WHERE previous.room_id = participants.room_id
          AND previous.guest_id = ? AND previous.membership_state <> 'active'
      ) RETURNING id, room_id`)
      .bind(session.guestId, now, id, credential.value, ...sessionBindings(session), rosterVersion, session.guestId),
    db.prepare(`SELECT ${fresh} AS fresh, p.id AS profile_id, p.guest_id IS NOT NULL AS claimed
      FROM rooms AS r LEFT JOIN participants AS p ON p.room_id = r.id AND p.id = ? WHERE r.id = (${invited}) AND NOT ${sealedRound}`)
      .bind(rosterVersion, id, credential.value, ...sessionBindings(session)),
  ])
  const claimed = write.results[0]
  if (claimed && 'room_id' in claimed) return { claimed }
  const current = status.results[0]
  if (current && 'fresh' in current) {
    if (current.claimed || current.fresh && current.profile_id) return { error: 'profile_unavailable' } as const
    if (!current.fresh) return { error: 'preview_changed' } as const
  }
  return {}
}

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

export function deleteRoom(db: D1Database, id: string, session: Session, now: number) {
  return db.prepare(`UPDATE rooms SET deleted_at = MAX(?, created_at)
    WHERE id = ? AND organizer_guest_id = ? AND deleted_at IS NULL AND expires_at > unixepoch() AND EXISTS (${liveSession})
    RETURNING deleted_at`).bind(now, id, session.guestId, ...sessionBindings(session)).first<{ deleted_at: number }>()
}

export function deletionPending(db: D1Database, id: string, session: Session) {
  return db.prepare(`SELECT deleted_at FROM rooms WHERE id=? AND deleted_at IS NOT NULL
    AND organizer_guest_id=? AND EXISTS (${liveSession})`)
    .bind(id,session.guestId,...sessionBindings(session)).first<{deleted_at:number}>()
}
