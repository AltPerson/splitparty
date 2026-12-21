import { isId, record, request } from '../../transport/api'

export type MemberAction = 'kick' | 'grant' | 'revoke'

type MembershipChange = {
  roomId: string
  actorVersion: number
  rosterVersion: number
} & (
  | { action: 'leave'; actorId: string }
  | { action: MemberAction; subjectId: string; subjectVersion: number }
)

export function changeMembership(guest: string, { roomId, ...change }: MembershipChange) {
  const { action, actorVersion, rosterVersion } = change
  const expectedId = action === 'leave' ? change.actorId : change.subjectId
  const body = action === 'leave' ? { action, actorVersion, rosterVersion } : change
  return request(`/api/rooms/${encodeURIComponent(roomId)}/membership`, (value): value is { participantId: string } =>
    record(value) && isId(value.participantId) && value.participantId === expectedId, { guest, method: 'POST', body })
}
