import { record, request } from '../../transport/api'

function deletionPath(roomId: string) {
  return `/api/rooms/${encodeURIComponent(roomId)}/delete` as const
}

export function deleteRoom(guest: string, roomId: string) {
  return request(deletionPath(roomId), (value): value is { purgePending: boolean } =>
    record(value) && typeof value.purgePending === 'boolean', { guest, method: 'POST' })
}

export function readDeletionState(guest: string, roomId: string) {
  return request(deletionPath(roomId), (value): value is { state: 'gone' | 'pending' | 'available' } =>
    record(value) && (value.state === 'gone' || value.state === 'pending' || value.state === 'available'), { guest })
}
