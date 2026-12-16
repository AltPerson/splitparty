import { formatRoomCode, normalizeRoomCode } from '../domain/room-codes'
import { newParticipantName, newRoomLabel } from '../domain/room-names'
import { invitationPageSize, profileInvitationPrefix } from '../domain/invitation-preview'
import type { InvitationPage } from '../domain/invitation-preview'
import { authenticatedSession, hashSecret, explicitReadActivity } from './guest-http'
import type { GuestEnv } from './guest-http'
import { apiError, roomDayUsed, exactKeys, expectedGuestError, idPattern, isRecord, newSecret, privateHeaders, readBody, readJson, requestGuard, secretPattern } from './http-security'
import * as rooms from './room-store'
import { defaultRoomCurrency, isRoomCurrency } from '../domain/room-currency'
import { roomCodeRetryAfter } from './room-code-rate-limit'
import { formerRooms } from './calculation-store'
import { cleanupExpiredRooms } from './room-cleanup'

type Route =
  | { action: 'rooms' | 'preview' | 'join' | 'restore' | 'former' | 'availability' | 'allowance'; allow: string }
  | { action: 'detail' | 'invitation' | 'participants' | 'delete' | 'membership' | 'remove-profile' | 'rename-profile' | 'rename' | 'profile-invitation'; allow: string; id: string }

export function roomRoute(path: string): Route | undefined {
  if (path === '/api/rooms') return { action: 'rooms', allow: 'GET, POST' }
  if (path === '/api/rooms/availability') return { action: 'availability', allow: 'GET' }
  if (path === '/api/rooms/allowance') return { action: 'allowance', allow: 'GET' }
  if (path === '/api/rooms/former') return { action: 'former', allow: 'GET' }
  if (path === '/api/invitations/preview') return { action: 'preview', allow: 'POST' }
  if (path === '/api/invitations/join') return { action: 'join', allow: 'POST' }
  if (path === '/api/invitations/restore') return { action: 'restore', allow: 'POST' }
  const match = path.match(/^\/api\/rooms\/([^/]+)(?:\/(invitation|participants|delete|membership|remove-profile|rename-profile|rename|profile-invitation))?$/)
  if (!match) return
  const [, id, suffix] = match
  if (suffix === 'invitation') return { action: 'invitation', allow: 'GET', id }
  if (suffix === 'profile-invitation') return { action: suffix, allow: 'POST', id }
  if (suffix === 'participants') return { action: 'participants', allow: 'POST', id }
  if (suffix === 'delete') return { action: 'delete', allow: 'GET, POST', id }
  if (suffix === 'membership' || suffix === 'remove-profile' || suffix === 'rename-profile' || suffix === 'rename') return { action: suffix, allow: 'POST', id }
  return { action: 'detail', allow: 'GET', id }
}

function reply(body: object, status = 200) {
  return Response.json(body, { status, headers: privateHeaders })
}

function roomView(row: rooms.Membership) {
  return {
    id: row.id, name: row.name, currency: row.currency, createdAt: row.created_at, closedAt: row.closed_at,
    participantId: row.participant_id, isOrganizer: Boolean(row.is_organizer),
    membershipVersion: row.membership_version, rosterVersion: row.roster_version, nameRevision: row.name_revision,
    canDelete: Boolean(row.can_delete),
    firstUsedAt: row.first_used_at,
  }
}

export function roomDetailsView(results: rooms.RoomDetailRow[]) {
  return {
    room: roomView(results[0]),
    participants: results.map((row) => ({
      id: row.profile_id, displayName: row.display_name, claimed: Boolean(row.claimed),
      membershipState: row.profile_state, membershipVersion: row.profile_version,
      returnGranted: Boolean(row.return_granted), canRevokeReturn: Boolean(row.can_revoke),
      canRemove: Boolean(row.can_remove),
    })),
  }
}

function returnOffer(returning: NonNullable<Awaited<ReturnType<typeof rooms.invitationReturn>>>, includeRoomSummary: boolean) {
  return reply({
    room: { id: returning.room_id, name: returning.name }, rosterVersion: returning.roster_version,
    returning: {
      displayName: returning.display_name, membershipVersion: returning.membership_version, allowed: Boolean(returning.allowed),
      ...(includeRoomSummary && returning.allowed && {
        participantCount: returning.participant_count,
        participantPreview: JSON.parse(returning.participant_preview ?? '[]'),
        finalized: Boolean(returning.finalized),
      }),
    },
  })
}

function invitationView(url: URL, invitation: { token: string; join_code: string }) {
  const link = new URL('/join', url.origin)
  link.hash = invitation.token
  return { invitationUrl: link.href, joinCode: formatRoomCode(invitation.join_code) }
}

function invitationCredential(data: Record<string, unknown>): rooms.InvitationCredential | null {
  if (Object.hasOwn(data, 'code') === Object.hasOwn(data, 'token')) return null
  if (typeof data.token === 'string' && secretPattern.test(data.token)) return { kind: 'token', value: data.token }
  const code = normalizeRoomCode(data.code)
  return code ? { kind: 'code', value: code } : null
}

function invitationPage(value: unknown): InvitationPage | null {
  if (!isRecord(value) || (!exactKeys(value, 'group', 'offset', 'participantCount', 'claimedCount') &&
    !exactKeys(value, 'group', 'offset', 'participantCount', 'claimedCount', 'rosterVersion'))) return null
  const { group, offset, participantCount, claimedCount, rosterVersion } = value
  if ((group !== 'claimed' && group !== 'unclaimed') ||
    typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset <= 0 || offset % invitationPageSize !== 0 ||
    typeof participantCount !== 'number' || !Number.isSafeInteger(participantCount) ||
    typeof claimedCount !== 'number' || !Number.isSafeInteger(claimedCount) || claimedCount < 0 || claimedCount > participantCount ||
    offset >= (group === 'claimed' ? claimedCount : participantCount - claimedCount) ||
    (rosterVersion !== undefined && !revision(rosterVersion))) return null
  return { group, offset, participantCount, claimedCount, rosterVersion }
}

function revision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

async function roomWriteError(db: D1Database, id: string, session: rooms.Session, organizerOnly = true) {
  const member = await rooms.roomAccess(db, id, session).first<rooms.Membership>()
  if (!member && !await rooms.invitationSessionIsLive(db, session)) return apiError(401, 'session_required')
  if (!member) return apiError(404, 'room_not_found')
  if (organizerOnly && !member.is_organizer) return apiError(403, 'organizer_required')
  if (member.closed_at !== null) return apiError(409, 'room_closed')
  return apiError(500, 'room_operation_failed')
}

function writeError(error: unknown) {
  const message = error instanceof Error ? error.message : ''
  if (message.includes('room_not_found')) return apiError(404, 'room_not_found')
  if (message.includes('profile_invitation_required')) return apiError(409, 'profile_invitation_required')
  if (message.includes('profile_creation_finalized')) return apiError(409, 'profile_creation_finalized')
  if (message.includes('roster_full')) return apiError(409, 'roster_full')
  if (message.includes('foreign_room_limit')) return apiError(409, 'foreign_room_limit')
  if (message.includes('active_room_exists')) return apiError(409, 'active_room_exists')
  if (message.includes('pending_expenses_exist')) return apiError(409, 'pending_expenses_exist')
  if (message.includes('UNIQUE constraint failed: rooms.organizer_guest_id')) return apiError(409, 'active_room_exists')
  if (message.includes('UNIQUE constraint failed: participants.room_id, participants.normalized_name')) return apiError(409, 'name_taken')
  if (message.includes('UNIQUE constraint failed: participants.room_id, participants.guest_id')) return apiError(409, 'already_joined')
  return apiError(500, 'room_operation_failed')
}

export async function handleRoom(request: Request, url: URL, route: Route, env?: GuestEnv) {
  let rotatedCookie: string | undefined
  const response = await roomResponse(request, url, route, env, cookie => { rotatedCookie = cookie })
  if (rotatedCookie && response.ok) response.headers.set('Set-Cookie', rotatedCookie)
  return response
}

async function roomResponse(request: Request, url: URL, route: Route, env: GuestEnv | undefined,
  rotatedCookie: (cookie: string) => void) {
  const rejected = requestGuard(request, url, route.allow, env?.ALLOW_LOCAL_HTTP)
  if (rejected) return rejected
  if (!env?.DB) return apiError(503, 'identity_unavailable')

  try {
    const configuredLimit = env.ROOM_DAILY_CREATION_LIMIT
    const dailyLimit = configuredLimit === undefined ? null : Number(configuredLimit)
    if ((route.action === 'availability' || route.action === 'rooms' && request.method === 'POST')
        && dailyLimit !== null && (!/^\d+$/.test(configuredLimit ?? '') || !Number.isSafeInteger(dailyLimit) || dailyLimit < 1)) {
      return apiError(503, 'room_operation_failed')
    }
    if (route.action === 'availability') return reply(await rooms.creationAvailability(env.DB, dailyLimit))
    const renew = request.method === 'GET'
      ? (route.action === 'detail' || route.action === 'rooms') && explicitReadActivity(request, url)
      : route.action !== 'preview'
    // Admissions need at least a room lifetime on the successor before the
    // room or membership is written. Do not rotate for previews or polling.
    const admission = request.method === 'POST' && (
      route.action === 'rooms' || route.action === 'join' || route.action === 'restore' || route.action === 'membership'
    )
    const session = await authenticatedSession(request, url, env, renew, admission ? rotatedCookie : undefined)
    if (!session) return apiError(401, 'session_required')
    const actor = session.guestId
    const mismatch = expectedGuestError(request, actor)
    if (mismatch) return mismatch
    const db = env.DB
    const unavailable = async (code: string) => await rooms.invitationSessionIsLive(db, session)
      ? apiError(404, code) : apiError(401, 'session_required')
    if ('id' in route && !idPattern.test(route.id)) return apiError(404, 'room_not_found')
    const now = Math.floor(Date.now() / 1000)
    if (request.method === 'GET') {
      switch (route.action) {
        case 'rooms': {
          const { results } = await rooms.listRooms(db, session)
          return reply({ rooms: results.map((row) => ({
            ...roomView(row),
            ...(row.finalized ? { finalized: true } : {}),
            participantCount: row.participant_count, participantPreview: JSON.parse(row.participant_preview),
          })) })
        }
        case 'allowance': {
          const allowance = await rooms.roomAllowance(db,session)
          return allowance ? reply(allowance) : apiError(401,'session_required')
        }
        case 'delete': {
          const row = await db.prepare(`SELECT r.organizer_guest_id, (${rooms.liveRoom}) AS available
            FROM rooms AS r WHERE r.id = ? AND EXISTS (${rooms.liveSession})`)
            .bind(route.id, ...rooms.sessionBindings(session)).first<{ organizer_guest_id: string; available: number }>()
          if (!await rooms.invitationSessionIsLive(db,session)) return apiError(401,'session_required')
          if (row && row.organizer_guest_id!==actor) return apiError(404,'room_not_found')
          return reply({ state: !row ? 'gone' : row.available ? 'available' : 'pending' })
        }
        case 'former': {
          const after = url.searchParams.getAll('after')
          if (after.length > 1 || (after.length && !idPattern.test(after[0]))) return apiError(400, 'invalid_cursor')
          return reply(await formerRooms(db, session, after[0] ?? null))
        }
        case 'detail': {
          const { results } = await rooms.roomDetails(db, route.id, session, url.searchParams.get('include') === 'finalizedCount')
          if (!results.length) return apiError(404, 'room_not_found')
          return reply({ ...roomDetailsView(results), finalizedCount: results[0].finalized_count,
            ...(results[0].has_pending !== undefined && { hasPending: Boolean(results[0].has_pending) }) })
        }
        case 'invitation': {
          const invite = await rooms.memberInvitation(db, route.id, session)
          if (invite) return reply(invitationView(url, invite))
          if (!await rooms.invitationSessionIsLive(db, session)) return apiError(401, 'session_required')
          return await roomWriteError(db, route.id, session, false)
        }
      }
    }
    if (route.action === 'delete') {
      if (!(await readBody(request, 0))) return apiError(400, 'unexpected_body')
      const member = await rooms.roomAccess(db, route.id, session).first<rooms.Membership>()
      if (member && !member.is_organizer) return apiError(403, 'organizer_required')
      const deleted = member && await rooms.deleteRoom(db, route.id, session, now) ||
        await rooms.deletionPending(db, route.id, session)
      if (!deleted) return await unavailable('room_not_found')
      try { await cleanupExpiredRooms(db,route.id) }
      catch { return reply({purgePending:true},202) }
      const pending = await db.prepare('SELECT 1 FROM rooms WHERE id=?').bind(route.id).first()
      return reply({purgePending:Boolean(pending)},pending?202:200)
    }

    const parsed = await readJson(request, 1024)
    if (parsed instanceof Response) return parsed
    const data = parsed.value
    if (!isRecord(data)) return apiError(400, 'invalid_body')
    if (route.action === 'rename') {
      const name = newRoomLabel(data.name)
      const { actorVersion, nameRevision } = data
      if (!name || !revision(actorVersion) || !revision(nameRevision) || !exactKeys(data, 'name', 'actorVersion', 'nameRevision')) {
        return apiError(400, 'invalid_body')
      }
      const changed = await rooms.renameRoom(db, route.id, session, name, actorVersion, nameRevision)
      if (changed) return reply(changed)
      const current = await rooms.roomAccess(db, route.id, session).first<rooms.Membership>()
      if (!current) return await unavailable('room_not_found')
      return apiError(409, current.closed_at !== null ? 'room_closed' :
        current.membership_version !== actorVersion ? 'membership_changed' : 'room_name_changed')
    }
    if (route.action === 'remove-profile' || route.action === 'rename-profile') {
      const { participantId, actorVersion, rosterVersion } = data
      const renaming = route.action === 'rename-profile'
      const profile = renaming ? newParticipantName(data.displayName) : undefined
      if ((renaming && !profile) || !exactKeys(data, 'participantId', 'actorVersion', 'rosterVersion', ...(renaming ? ['displayName'] : [])) || typeof participantId !== 'string' ||
        !idPattern.test(participantId) || !revision(actorVersion) || !revision(rosterVersion)) return apiError(400, 'invalid_body')
      const intent = { actorVersion, rosterVersion }
      const changed = profile ? await rooms.renameProfile(db, route.id, participantId, session, intent, profile)
        : await rooms.removeProfile(db, route.id, participantId, session, intent)
      if (changed) return reply({ participantId: changed.id, ...(profile && { displayName: profile.display }) })
      const current = await rooms.roomAccess(db, route.id, session).first<rooms.Membership>()
      if (!current) return await unavailable('room_not_found')
      if (current.closed_at !== null) return apiError(409, 'room_closed')
      return apiError(409, current.roster_version === rosterVersion && current.membership_version === actorVersion
        ? renaming ? 'profile_rename_unavailable' : 'profile_removal_unavailable' : 'membership_changed')
    }
    if (route.action === 'rooms') {
      const name = newRoomLabel(data.name)
      const profile = newParticipantName(data.displayName)
      const currency = Object.hasOwn(data, 'currency') ? data.currency : defaultRoomCurrency
      if (!name || !profile || !isRoomCurrency(currency) ||
          !exactKeys(data, 'name', 'displayName', ...(Object.hasOwn(data, 'currency') ? ['currency'] : []))) return apiError(400, 'invalid_body')
      const token = newSecret()
      let room
      try { room = await rooms.createRoom(db, session, name, profile, token, dailyLimit, currency) }
      catch (error) {
        if (!(error instanceof Error) || !error.message.includes('room_day_used')) throw error
        const allowance = await rooms.roomAllowance(db, session)
        return allowance ? roomDayUsed(allowance.resetAt) : apiError(401, 'session_required')
      }
      if (room) return reply({ room: roomView(room), ...invitationView(url, room) }, 201)
      if (!await rooms.invitationSessionIsLive(db, session)) return apiError(401, 'session_required')
      const state = await rooms.creationAvailability(db, dailyLimit)
      return apiError(429, 'room_creation_budget', {
        'Retry-After': state.available ? '0' : new Date(state.resetAt * 1000).toUTCString(),
      })
    }
    if (route.action === 'participants') {
      const profile = newParticipantName(data.displayName)
      const generation = data.membershipVersion ?? 0
      if (!profile || !revision(generation) || (!exactKeys(data, 'displayName') &&
        !exactKeys(data, 'displayName', 'membershipVersion'))) return apiError(400, 'invalid_body')
      const created = await rooms.addUnclaimed(db, route.id, session, profile, now, generation)
      return created ? reply({ id: created.id, displayName: profile.display, claimed: false }, 201)
        : await roomWriteError(db, route.id, session, false)
    }
    if (route.action === 'membership') {
      const { action, actorVersion, rosterVersion, subjectVersion, subjectId } = data
      if (!revision(actorVersion) || !revision(rosterVersion)) return apiError(400, 'invalid_body')
      if (action === 'leave') {
        if (!exactKeys(data, 'action', 'actorVersion', 'rosterVersion')) return apiError(400, 'invalid_body')
      } else if ((action !== 'kick' && action !== 'grant' && action !== 'revoke') ||
        !exactKeys(data, 'action', 'actorVersion', 'rosterVersion', 'subjectVersion', 'subjectId') ||
        !revision(subjectVersion) || typeof subjectId !== 'string' || !idPattern.test(subjectId)) {
        return apiError(400, 'invalid_body')
      }
      const result = await rooms.changeMembership(db, route.id, session, action, actorVersion, rosterVersion,
        action === 'leave' ? null : subjectId as string, action === 'leave' ? actorVersion : subjectVersion as number)
      if (result) return reply({ participantId: result.id })
      if (!await rooms.roomAccess(db, route.id, session).first()) return await unavailable('room_not_found')
      return apiError(409, 'membership_changed')
    }
    if (route.action === 'profile-invitation') {
      if (!exactKeys(data, 'participantId') || typeof data.participantId !== 'string' || !idPattern.test(data.participantId)) {
        return apiError(400, 'invalid_body')
      }
      const token = newSecret()
      const issued = await rooms.issueProfileInvite(db, route.id, data.participantId, session, await hashSecret(token))
      if (!issued) {
        const member = await rooms.roomAccess(db, route.id, session).first<rooms.Membership>()
        if (!member) return await unavailable('room_not_found')
        return apiError(409, 'profile_invite_unavailable')
      }
      const link = new URL('/join', url.origin)
      link.hash = profileInvitationPrefix + token
      return reply({ invitationUrl: link.href }, 201)
    }
    if ((route.action === 'preview' || route.action === 'join') && Object.hasOwn(data, 'profileToken')) {
      if (!exactKeys(data, 'profileToken') || typeof data.profileToken !== 'string' || !secretPattern.test(data.profileToken)) {
        return apiError(400, 'invalid_body')
      }
      const hash = await hashSecret(data.profileToken)
      if (route.action === 'preview') {
        const profile = await rooms.previewProfileInvite(db, hash, session)
        return profile ? reply({
          room: { id: profile.room_id, name: profile.name },
          finalized: Boolean(profile.finalized),
          profile: { id: profile.id, displayName: profile.display_name },
          claimedCount: profile.claimed_count, claimedDisplayNames: JSON.parse(profile.claimed_names),
        }) : await unavailable('invitation_not_found')
      }
      const joined = await rooms.redeemProfileInvite(db, hash, session, now)
      return joined ? reply({ roomId: joined.room_id, participantId: joined.id }) : await unavailable('invitation_not_found')
    }
    if ((route.action === 'preview' || route.action === 'restore') && Object.hasOwn(data, 'roomId')) {
      if (typeof data.roomId !== 'string' || !idPattern.test(data.roomId)) return apiError(400, 'invalid_body')
      const target = { kind: 'roomId' as const, value: data.roomId }
      if (route.action === 'preview') {
        if (!exactKeys(data, 'roomId', 'versioned') || data.versioned !== true) return apiError(400, 'invalid_body')
        const returning = await rooms.invitationReturn(db, target, session, true)
        return returning?.allowed ? returnOffer(returning, true) : await unavailable('room_not_found')
      }
      if (!exactKeys(data, 'roomId', 'membershipVersion', 'rosterVersion') ||
          !revision(data.membershipVersion) || !revision(data.rosterVersion)) return apiError(400, 'invalid_body')
      const result = await rooms.restoreMembership(db, target, session, data.membershipVersion, data.rosterVersion)
      if (result) return reply({ roomId: result.room_id, participantId: result.id })
      return await rooms.invitationSessionIsLive(db, session)
        ? apiError(409, 'membership_changed') : apiError(401, 'session_required')
    }
    const credential = invitationCredential(data)
    if (!credential) return apiError(400, 'invalid_body')
    const page = route.action === 'preview' && exactKeys(data, credential.kind, 'page') ? invitationPage(data.page) : null
    const versionedPreview = data.versioned === true && exactKeys(data, credential.kind, 'versioned')
    const preview = route.action === 'preview' && (exactKeys(data, credential.kind) || versionedPreview || page !== null)
    const restore = route.action === 'restore' && exactKeys(data, credential.kind, 'membershipVersion', 'rosterVersion') &&
      revision(data.membershipVersion) && revision(data.rosterVersion)
    const claimVersion = data.rosterVersion
    const profileId = route.action === 'join' &&
      (exactKeys(data, credential.kind, 'participantId') ||
        exactKeys(data, credential.kind, 'participantId', 'rosterVersion') && revision(claimVersion))
      && typeof data.participantId === 'string' && idPattern.test(data.participantId) ? data.participantId : null
    const profile = route.action === 'join' && exactKeys(data, credential.kind, 'displayName')
      ? newParticipantName(data.displayName) : null
    if (!preview && !profileId && !profile && !restore) return apiError(400, 'invalid_body')
    if (credential.kind === 'code') {
      const retryAfter = await roomCodeRetryAfter(db, actor, now)
      if (retryAfter !== null) {
        return apiError(429, 'room_code_rate_limited', { 'Retry-After': String(retryAfter) })
      }
    }
    if (restore) {
      const result = await rooms.restoreMembership(db, credential, session, data.membershipVersion as number, data.rosterVersion as number)
      if (result) return reply({ roomId: result.room_id, participantId: result.id })
      return await rooms.invitationSessionIsLive(db, session)
        ? apiError(409, 'membership_changed') : apiError(401, 'session_required')
    }
    if (preview) {
      const includeRoomSummary = versionedPreview && request.headers.get('X-SplitParty-Room-Summary') === '1'
      const returning = await rooms.invitationReturn(db, credential, session, includeRoomSummary)
      if (returning) {
        if (!versionedPreview) return apiError(409, 'membership_changed')
        return returnOffer(returning, includeRoomSummary)
      }
      const { results: [snapshot] } = await rooms.invitePreview(db, credential, session, page)
      if (!snapshot || snapshot.finalized && !snapshot.active_member && snapshot.total === snapshot.claimed) {
        return await unavailable('invitation_not_found')
      }
      if (snapshot.finalized && !snapshot.active_member) return apiError(409, 'profile_invitation_required')
      if (!snapshot.fresh) return apiError(409, 'preview_changed')
      const { id, name, total, claimed, retained, claimed_json, unclaimed_json } = snapshot
      return reply({
        room: { id, name }, participantCount: total, claimedCount: claimed,
        ...(versionedPreview && request.headers.get('X-SplitParty-Membership') === '1' && { activeMember: Boolean(snapshot.active_member) }),
        ...(!page && { retainedProfileCount: retained, ...(snapshot.finalized && { finalized: true }) }),
        ...((versionedPreview || page?.rosterVersion !== undefined) && { rosterVersion: snapshot.roster_version }),
        ...(page && { group: page.group, offset: page.offset }),
        ...(claimed_json !== undefined && { claimedDisplayNames: JSON.parse(claimed_json) }),
        ...(unclaimed_json !== undefined && { unclaimedParticipants: JSON.parse(unclaimed_json) }),
      })
    }
    if (profileId) {
      const result = await rooms.claimProfile(db, credential, profileId, session, now, revision(claimVersion) ? claimVersion : null)
      if (result.claimed) return reply({ roomId: result.claimed.room_id, participantId: result.claimed.id })
      return result.error ? apiError(409, result.error) : await unavailable('invitation_or_profile_not_found')
    }
    if (profile) {
      try {
        const joined = await rooms.joinAsNew(db, credential, session, profile, now)
        return joined ? reply({ roomId: joined.room_id, participantId: joined.id }, 201) : await unavailable('invitation_not_found')
      } catch (error) {
        const failure = writeError(error)
        if (error instanceof Error && error.message.includes('roster_full') &&
          await rooms.alreadyInInvitedRoom(db, credential, session)) return apiError(409, 'already_joined')
        if (!(error instanceof Error) ||
          !error.message.includes('UNIQUE constraint failed: participants.room_id, participants.normalized_name')) return failure
        const conflict = await rooms.invitationNameConflict(db, credential, session, profile.normalized)
        if (!conflict) return await rooms.invitationSessionIsLive(db, session) ? failure : apiError(401, 'session_required')
        if (conflict.finalized) return apiError(409, 'profile_creation_finalized')
        if (conflict.joined) return apiError(409, 'already_joined')
        if (!conflict.visible) return failure
        const { display_name: displayName, unclaimed_id: id, roster_version: rosterVersion } = conflict
        return reply({ error: { code: 'name_taken', profile: id ? { displayName, id, claimed: false, rosterVersion } : { displayName, claimed: true } } }, 409)
      }
    }
    return apiError(400, 'invalid_body')
  } catch (error) {
    return writeError(error)
  }
}
