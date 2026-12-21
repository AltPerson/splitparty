import { profileInvitationPrefix } from '../../../domain/invitation-preview'
import { normalizeRoomCode } from '../../../domain/room-codes'
import { credentialUrl, record, request } from '../../transport/api'

export interface Invitation { invitationUrl: string; joinCode: string }

export function isInvitation(value: unknown): value is Invitation {
  return record(value) && Boolean(normalizeRoomCode(value.joinCode)) && credentialUrl(value.invitationUrl, '/join')
}

export function readRoomInvitation(guest: string, roomId: string, signal?: AbortSignal) {
  return request(`/api/rooms/${encodeURIComponent(roomId)}/invitation`, isInvitation, { guest, signal })
}

function isProfileInvitation(value: unknown): value is { invitationUrl: string } {
  return record(value) && credentialUrl(value.invitationUrl, '/join', profileInvitationPrefix)
}

export function issueProfileInvitation(guest: string, { roomId, participantId }: { roomId: string; participantId: string }) {
  return request(`/api/rooms/${encodeURIComponent(roomId)}/profile-invitation`, isProfileInvitation, {
    guest, method: 'POST', body: { participantId },
  })
}
