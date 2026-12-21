import { newParticipantName } from '../../domain/room-names'
import { apiError, exactKeys, reply, revision, validId } from '../http/http-security'
import { isSessionLive } from './room-store'
import type { InvitationCredential, Session } from './room-store'
import { checkRoomCodeLimit } from './invitation-credential.http'
import { claimProfile, joinAsNew, resolveJoinConflict } from './join-room.store'

type JoinRequest = {
  db: D1Database
  session: Session
  credential: InvitationCredential
  data: Record<string, unknown>
  now: number
}

function parseJoin(data: Record<string, unknown>, key: InvitationCredential['kind']) {
  if (exactKeys(data, key, 'displayName')) {
    const profile = newParticipantName(data.displayName)
    if (profile) return { kind: 'new' as const, profile }
    return
  }

  const { participantId, rosterVersion } = data
  if (!validId(participantId)) return
  if (exactKeys(data, key, 'participantId')) return { kind: 'claim' as const, participantId, rosterVersion: null }
  if (exactKeys(data, key, 'participantId', 'rosterVersion') && revision(rosterVersion)) {
    return { kind: 'claim' as const, participantId, rosterVersion }
  }
}

function accepted(receipt: { roomId: string; participantId: string }, status: 200 | 201) {
  return { response: reply(receipt, status), roomToNotify: validId(receipt.roomId) ? receipt.roomId : null }
}

export async function handleJoinRoom({ db, session, credential, data, now }: JoinRequest) {
  const join = parseJoin(data, credential.kind)
  if (!join) return apiError(400, 'invalid_body')
  if (credential.kind === 'code') {
    const limited = await checkRoomCodeLimit(db, session, now)
    if (limited) return limited
  }

  if (join.kind === 'claim') {
    const result = await claimProfile({
      db, credential, session, now, participantId: join.participantId, rosterVersion: join.rosterVersion,
    })
    if (result?.claimed) return accepted(result.claimed, 200)
    if (result?.error) return apiError(409, result.error)
    return await isSessionLive(db, session) ? apiError(404, 'invitation_or_profile_not_found') : apiError(401, 'session_required')
  }

  try {
    const joined = await joinAsNew(db, credential, session, join.profile, now)
    if (joined) return accepted(joined, 201)
    return await isSessionLive(db, session) ? apiError(404, 'invitation_not_found') : apiError(401, 'session_required')
  } catch (error) {
    const conflict = await resolveJoinConflict(db, credential, session, join.profile.normalized, error)
    if (!conflict) throw error
    if (conflict.code === 'session_required') return apiError(401, conflict.code)
    return reply({ error: conflict }, 409)
  }
}
