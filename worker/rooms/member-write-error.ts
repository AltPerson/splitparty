import { apiError } from '../http/http-security'
import type { Session } from './room-store'
import { memberWriteFailure, type MemberWrite } from './membership.store'

export async function memberWriteError(db: D1Database, id: string, session: Session, action: MemberWrite) {
  const code = await memberWriteFailure(db, id, session, action)
  if (code === 'session_required') return apiError(401, code)
  if (code === 'room_not_found') return apiError(404, code)
  if (code === 'room_operation_failed') return apiError(500, code)
  return apiError(409, code)
}
