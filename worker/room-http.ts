import { authenticatedSession, explicitReadActivity } from './session-auth'
import type { WorkerEnv } from './environment'
import {
  apiError, expectedGuestError, idPattern, isRecord,
  readJson, reply, requestGuard,
} from './http-security'
import * as rooms from './room-store'
import { handleCreateRoom } from './rooms/create-room.http'
import { creationAvailability, roomAllowance } from './rooms/create-room.store'
import { handleRoomDeletion } from './rooms/delete-room.http'
import { invitationCredential } from './rooms/invitation-credential.http'
import { handleInvitationPreview, handleMemberInvitation } from './rooms/invitations.http'
import { handleJoinRoom } from './rooms/join-room.http'
import { handleAddParticipant, handleMembershipChange } from './rooms/membership.http'
import { handleIssueProfileInvite, handleProfileToken } from './rooms/profile-invitation.http'
import { handleRoomEdit } from './rooms/room-edits.http'
import { handleRestore, previewFormerRoom } from './rooms/room-return.http'
import { roomDetailsView, roomView } from './rooms/room-views'
import { formerRooms } from './calculation-store'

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

function writeError(error: unknown) {
  const code = rooms.roomWriteFailure(error)
  if (code === 'room_not_found') return apiError(404, code)
  if (code === 'room_operation_failed') return apiError(500, code)
  return apiError(409, code)
}

export async function handleRoom(request: Request, url: URL, route: Route, env?: WorkerEnv) {
  let rotatedCookie: string | undefined
  const result = await roomResponse(request, url, route, env, cookie => { rotatedCookie = cookie })
  const response = result instanceof Response ? result : result.response
  if (rotatedCookie && response.ok) response.headers.set('Set-Cookie', rotatedCookie)
  return result
}

async function roomResponse(request: Request, url: URL, route: Route, env: WorkerEnv | undefined,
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
    if (route.action === 'availability') return reply(await creationAvailability(env.DB, dailyLimit))
    const renew = request.method === 'GET'
      ? (route.action === 'detail' || route.action === 'rooms') && explicitReadActivity(request, url)
      : route.action !== 'preview'
    // Admissions need at least a room lifetime on the successor before the
    // room or membership is written. Do not rotate for previews or polling.
    const admission = request.method === 'POST' && (
      route.action === 'rooms' || route.action === 'join' || route.action === 'restore' || route.action === 'membership'
    )
    const session = await authenticatedSession(request, url, env, {
      renew, rotatedCookie: admission ? rotatedCookie : undefined,
    })
    if (!session) return apiError(401, 'session_required')
    const mismatch = expectedGuestError(request, session.guestId)
    if (mismatch) return mismatch
    const db = env.DB
    if ('id' in route && !idPattern.test(route.id)) return apiError(404, 'room_not_found')
    const now = Math.floor(Date.now() / 1000)
    if (route.action === 'delete') return await handleRoomDeletion({ request, db, id: route.id, session, now })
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
          const allowance = await roomAllowance(db, session)
          return allowance ? reply(allowance) : apiError(401, 'session_required')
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
          return await handleMemberInvitation({ db, id: route.id, session, url })
        }
      }
    }
    const parsed = await readJson(request, 1024)
    if (parsed instanceof Response) return parsed
    const data = parsed.value
    if (!isRecord(data)) return apiError(400, 'invalid_body')
    if (route.action === 'rooms') {
      return await handleCreateRoom({ db, session, url, data, dailyLimit })
    }
    if (route.action === 'rename' || route.action === 'remove-profile' || route.action === 'rename-profile') {
      return await handleRoomEdit({ action: route.action, db, id: route.id, session, data })
    }
    if (route.action === 'participants') {
      return await handleAddParticipant({ db, id: route.id, session, data, now })
    }
    if (route.action === 'membership') {
      return await handleMembershipChange({ db, id: route.id, session, data })
    }
    if (route.action === 'profile-invitation') {
      return await handleIssueProfileInvite({ db, session, data, id: route.id, url })
    }
    if ((route.action === 'preview' || route.action === 'join') && Object.hasOwn(data, 'profileToken')) {
      return await handleProfileToken({ action: route.action, db, session, data, now })
    }
    if (route.action === 'restore') return await handleRestore({ db, session, data, now })
    if (route.action === 'preview' && Object.hasOwn(data, 'roomId')) {
      return await previewFormerRoom({ db, session, data })
    }
    const credential = invitationCredential(data)
    if (!credential) return apiError(400, 'invalid_body')
    if (route.action === 'join') return await handleJoinRoom({ db, session, credential, data, now })
    if (route.action !== 'preview') return apiError(400, 'invalid_body')
    return await handleInvitationPreview({ request, db, session, credential, data, now })
  } catch (error) {
    return writeError(error)
  }
}
