import { isId, record, request } from '../../api'

export type MemberAction = 'kick' | 'grant' | 'revoke'

type MembershipChange = {
  roomId: string
  actorVersion: number
  rosterVersion: number
} & (
  | { action: 'leave' }
  | { action: MemberAction; subjectId: string; subjectVersion: number }
)

export function changeMembership(guest: string, { roomId, ...body }: MembershipChange) {
  return request(`/api/rooms/${encodeURIComponent(roomId)}/membership`, (value): value is { participantId: string } =>
    record(value) && isId(value.participantId), { guest, method: 'POST', body })
}
