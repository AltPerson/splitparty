import { ApiError, isId, isMembership, optionalParticipantPreview, record, request, timestamp } from '../../transport/api'
import type { Membership, PreviewRoom } from '../../transport/api'

export interface ListedMembership extends Membership {
  finalized?: true
  participantCount: number
  participantPreview: string[]
}

export interface FormerRoom extends PreviewRoom {
  pending: boolean
  participantCount?: number
  participantPreview?: string[]
  finalized?: boolean
  canReturn?: boolean
}

export interface FormerRoomPage {
  rooms: FormerRoom[]
  nextAfter: string | null
}

function listedMembership(room: unknown): room is ListedMembership {
  return record(room) && (room.finalized === undefined || room.finalized === true) &&
    timestamp(room.participantCount) && room.participantCount > 0 &&
    Array.isArray(room.participantPreview) && room.participantPreview.length === Math.min(3, room.participantCount) &&
    room.participantPreview.every(name => typeof name === 'string' && name.length > 0) &&
    isMembership(room)
}

export function listRooms(guest: string, signal?: AbortSignal) {
  return request('/api/rooms', (value): value is { rooms: ListedMembership[] } =>
    record(value) && Array.isArray(value.rooms) && value.rooms.every(listedMembership), { guest, signal })
}

function formerRoom(room: unknown): room is FormerRoom {
  return record(room) && isId(room.id) && typeof room.name === 'string' && typeof room.pending === 'boolean' &&
    (room.participantCount === undefined || timestamp(room.participantCount)) &&
    optionalParticipantPreview(room.participantCount, room.participantPreview) &&
    (room.canReturn === undefined || typeof room.canReturn === 'boolean') &&
    (room.finalized === undefined || typeof room.finalized === 'boolean')
}

function formerRoomPage(value: unknown): value is FormerRoomPage {
  return record(value) && (value.nextAfter === null || isId(value.nextAfter)) &&
    Array.isArray(value.rooms) && value.rooms.length <= 20 && value.rooms.every(formerRoom)
}

export async function listFormerRooms(guest: string, after: string | null, signal: AbortSignal) {
  const query = after ? '?after=' + encodeURIComponent(after) : ''
  const page = await request(`/api/rooms/former${query}`, formerRoomPage, { guest, signal })
  // The list loads automatically, so a cursor that stalls or moves back would loop.
  if (page.nextAfter && after && page.nextAfter <= after) throw new ApiError(200, 'invalid_response')
  return page
}
