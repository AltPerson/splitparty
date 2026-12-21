import { apiError, exactKeys, reply, revision, validId } from '../http/http-security'
import { isSessionLive } from './room-store'
import type { Session } from './room-store'
import { checkRoomCodeLimit, invitationCredential } from './invitation-credential.http'
import { readReturnOffer, restoreMembership } from './room-return.store'

type ReturnRequest = { db: D1Database; session: Session; data: Record<string, unknown> }

export async function previewFormerRoom({ db, session, data }: ReturnRequest) {
  if (!validId(data.roomId) || !exactKeys(data, 'roomId', 'versioned') || data.versioned !== true) {
    return apiError(400, 'invalid_body')
  }
  const offer = await readReturnOffer(db, { kind: 'roomId', value: data.roomId }, session, true)
  if (offer?.returning.allowed) return reply(offer)
  return await isSessionLive(db, session) ? apiError(404, 'room_not_found') : apiError(401, 'session_required')
}

export async function handleRestore({ db, session, data, now }: ReturnRequest & { now: number }) {
  const { membershipVersion, rosterVersion } = data
  const target = validId(data.roomId) ? { kind: 'roomId' as const, value: data.roomId } : invitationCredential(data)
  if (!target || !exactKeys(data, target.kind, 'membershipVersion', 'rosterVersion') ||
      !revision(membershipVersion) || !revision(rosterVersion)) return apiError(400, 'invalid_body')

  if (target.kind === 'code') {
    const limited = await checkRoomCodeLimit(db, session, now)
    if (limited) return limited
  }
  const restored = await restoreMembership(db, target, session, membershipVersion, rosterVersion)
  if (!restored) {
    return await isSessionLive(db, session) ? apiError(409, 'membership_changed') : apiError(401, 'session_required')
  }
  return { response: reply(restored), roomToNotify: validId(restored.roomId) ? restored.roomId : null }
}
