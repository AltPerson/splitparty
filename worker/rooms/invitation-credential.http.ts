import { normalizeRoomCode } from '../../domain/room-codes'
import { apiError, secretPattern } from '../http/http-security'
import { roomCodeRetryAfter } from './room-code-rate-limit'
import type { InvitationCredential, Session } from './room-store'

export function invitationCredential(data: Record<string, unknown>): InvitationCredential | null {
  if (Object.hasOwn(data, 'code') === Object.hasOwn(data, 'token')) return null
  if (typeof data.token === 'string' && secretPattern.test(data.token)) return { kind: 'token', value: data.token }
  const code = normalizeRoomCode(data.code)
  return code ? { kind: 'code', value: code } : null
}

export async function checkRoomCodeLimit(db: D1Database, session: Session, now: number) {
  const retryAfter = await roomCodeRetryAfter(db, session.guestId, now)
  if (retryAfter !== null) {
    return apiError(429, 'room_code_rate_limited', { 'Retry-After': String(retryAfter) })
  }
}
