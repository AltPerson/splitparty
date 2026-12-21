import { apiError, readBody, reply } from '../http/http-security'
import type { Session } from './room-store'
import { beginRoomDeletion, deletionState, purgeDeletedRoom } from './delete-room.store'

type DeletionRequest = { request: Request; db: D1Database; id: string; session: Session; now: number }

const refusalStatus = { session_required: 401, room_not_found: 404, organizer_required: 403 }

export async function handleRoomDeletion({ request, db, id, session, now }: DeletionRequest) {
  if (request.method === 'GET') {
    const state = await deletionState(db, id, session)
    if (state === 'session_required' || state === 'room_not_found') return apiError(refusalStatus[state], state)
    return reply({ state })
  }

  if (!(await readBody(request, 0))) return apiError(400, 'unexpected_body')
  const outcome = await beginRoomDeletion(db, id, session, now)
  if (outcome !== 'accepted') return apiError(refusalStatus[outcome], outcome)

  const purgePending = await purgeDeletedRoom(db, id) === 'pending'
  return { response: reply({ purgePending }, purgePending ? 202 : 200), roomToNotify: id }
}
