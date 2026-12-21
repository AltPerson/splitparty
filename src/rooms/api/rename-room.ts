import { record, request } from '../../transport/api'

type RoomRename = {
  roomId: string
  name: string
  actorVersion: number
  nameRevision: number
}

export function renameRoom(guest: string, { roomId, name, actorVersion, nameRevision }: RoomRename) {
  return request(`/api/rooms/${encodeURIComponent(roomId)}/rename`, (value): value is { name: string } =>
    record(value) && value.name === name, { guest, method: 'POST', body: { name, actorVersion, nameRevision } })
}
