import { newParticipantName } from '../../domain/room-names'
import { apiError, exactKeys, reply, revision, validId } from '../http-security'
import type { Session } from '../room-store'
import { addUnclaimed, changeMembership, memberWriteFailure } from './membership.store'
import type { MembershipChange, MemberWrite } from './membership.store'

type MemberRequest = {
  db: D1Database
  id: string
  session: Session
  data: Record<string, unknown>
}

export async function memberWriteError(db: D1Database, id: string, session: Session, action: MemberWrite) {
  const code = await memberWriteFailure(db, id, session, action)
  if (code === 'session_required') return apiError(401, code)
  if (code === 'room_not_found') return apiError(404, code)
  if (code === 'room_operation_failed') return apiError(500, code)
  return apiError(409, code)
}

export async function handleAddParticipant({ db, id, session, data, now }: MemberRequest & { now: number }) {
  const profile = newParticipantName(data.displayName)
  const version = data.membershipVersion ?? 0
  if (!profile || !revision(version)) return apiError(400, 'invalid_body')
  if (!exactKeys(data, 'displayName') && !exactKeys(data, 'displayName', 'membershipVersion')) {
    return apiError(400, 'invalid_body')
  }
  const created = await addUnclaimed(db, id, session, profile, now, version)
  if (!created) return memberWriteError(db, id, session, 'participants')
  const response = reply({ id: created.id, displayName: profile.display, claimed: false }, 201)
  return { response, roomToNotify: id }
}

function parseMembershipChange(data: Record<string, unknown>): MembershipChange | undefined {
  const { action, actorVersion, rosterVersion, subjectVersion, subjectId } = data
  if (!revision(actorVersion) || !revision(rosterVersion)) return
  const keys = ['action', 'actorVersion', 'rosterVersion']
  if (action === 'leave') {
    if (exactKeys(data, ...keys)) return { action, actorVersion, rosterVersion }
    return
  }
  if (action !== 'kick' && action !== 'grant' && action !== 'revoke') return
  if (!exactKeys(data, ...keys, 'subjectVersion', 'subjectId') || !revision(subjectVersion) || !validId(subjectId)) return
  return { action, actorVersion, rosterVersion, subjectId, subjectVersion }
}

export async function handleMembershipChange({ db, id, session, data }: MemberRequest) {
  const change = parseMembershipChange(data)
  if (!change) return apiError(400, 'invalid_body')
  const changed = await changeMembership(db, id, session, change)
  if (!changed) return memberWriteError(db, id, session, 'membership')
  return { response: reply({ participantId: changed.id }), roomToNotify: id }
}
