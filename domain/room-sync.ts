export const roomSyncProtocol = 'splitparty.room.v1'
export const roomSyncGuestProtocolPrefix = 'guest.'
export const roomSyncPing = 'ping'
export const roomSyncPong = 'pong'
export const roomSyncCloseCodes = { access: 4001, room: 4004, capacity: 4008, retry: 1013 } as const

export type RoomSyncEvent =
  | { type: 'ready' | 'changed'; revision: number }
  | { type: 'unavailable'; reason: 'room' | 'access' | 'capacity' }

export function isRoomSyncEvent(value: unknown): value is RoomSyncEvent {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const event = value as Record<string, unknown>
  if (Object.keys(event).length !== 2) return false
  if (event.type === 'ready' || event.type === 'changed') {
    return typeof event.revision === 'number' && Number.isSafeInteger(event.revision) && event.revision >= 0
  }
  return event.type === 'unavailable' && ['room', 'access', 'capacity'].includes(event.reason as string)
}
