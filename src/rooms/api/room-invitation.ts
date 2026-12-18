import { normalizeRoomCode } from '../../../domain/room-codes'
import { credentialUrl, record, request } from '../../api'

export interface Invitation { invitationUrl: string; joinCode: string }

export function isInvitation(value: unknown): value is Invitation {
  return record(value) && Boolean(normalizeRoomCode(value.joinCode)) && credentialUrl(value.invitationUrl, '/join')
}

export function readRoomInvitation(guest: string, roomId: string, signal?: AbortSignal) {
  return request(`/api/rooms/${encodeURIComponent(roomId)}/invitation`, isInvitation, { guest, signal })
}
