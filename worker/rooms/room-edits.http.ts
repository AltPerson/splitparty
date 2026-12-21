import { newParticipantName, newRoomLabel } from '../../domain/room-names'
import { apiError, exactKeys, reply, revision, validId } from '../http/http-security'
import type { Session } from './room-store'
import { editConflict, removeProfile, renameProfile, renameRoom } from './room-edits.store'

type EditRequest = {
  action: 'rename' | 'rename-profile' | 'remove-profile'
  db: D1Database
  id: string
  session: Session
  data: Record<string, unknown>
}

function conflictResponse(code: Awaited<ReturnType<typeof editConflict>>) {
  if (code === 'session_required') return apiError(401, code)
  if (code === 'room_not_found') return apiError(404, code)
  return apiError(409, code)
}

export async function handleRoomEdit({ action, db, id, session, data }: EditRequest) {
  const { actorVersion, nameRevision, participantId, rosterVersion } = data
  if (!revision(actorVersion)) return apiError(400, 'invalid_body')

  if (action === 'rename') {
    const name = newRoomLabel(data.name)
    if (!name || !revision(nameRevision) || !exactKeys(data, 'name', 'actorVersion', 'nameRevision')) {
      return apiError(400, 'invalid_body')
    }
    const changed = await renameRoom(db, id, session, name, actorVersion, nameRevision)
    if (!changed) return conflictResponse(await editConflict(db, id, session, { action, actorVersion }))
    return { response: reply(changed), roomToNotify: id }
  }

  if (!validId(participantId) || !revision(rosterVersion)) return apiError(400, 'invalid_body')
  const keys = ['participantId', 'actorVersion', 'rosterVersion']
  const intent = { actorVersion, rosterVersion }
  if (action === 'rename-profile') {
    const profile = newParticipantName(data.displayName)
    if (!profile || !exactKeys(data, ...keys, 'displayName')) return apiError(400, 'invalid_body')
    const changed = await renameProfile(db, id, participantId, session, intent, profile)
    if (changed) return { response: reply({ participantId: changed.id, displayName: profile.display }), roomToNotify: id }
  } else {
    if (!exactKeys(data, ...keys)) return apiError(400, 'invalid_body')
    const removed = await removeProfile(db, id, participantId, session, intent)
    if (removed) return { response: reply({ participantId: removed.id }), roomToNotify: id }
  }
  return conflictResponse(await editConflict(db, id, session, { action, ...intent }))
}
