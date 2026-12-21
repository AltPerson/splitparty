import { record, request, timestamp } from '../../transport/api'

type RoomAllowance = { limit: 1 } & (
  | { remaining: 0; resetAt: number }
  | { remaining: 1; resetAt: null }
)

type RoomCreationAvailability = {
  available: boolean
  resetAt: number
} & (
  | { limit: number; remaining: number }
  | { limit?: never; remaining?: never }
)

function isRoomAllowance(value: unknown): value is RoomAllowance {
  if (!record(value) || value.limit !== 1) return false
  if (value.remaining === 0) return timestamp(value.resetAt)
  return value.remaining === 1 && value.resetAt === null
}

function isRoomCreationAvailability(value: unknown): value is RoomCreationAvailability {
  if (!record(value) || typeof value.available !== 'boolean' || !timestamp(value.resetAt)) return false
  if (value.limit === undefined && value.remaining === undefined) return true
  return timestamp(value.limit) && timestamp(value.remaining) && value.remaining <= value.limit
}

export function readRoomAllowance(guest: string, signal?: AbortSignal) {
  return request('/api/rooms/allowance', isRoomAllowance, { guest, signal })
}

export function readRoomCreationAvailability(signal?: AbortSignal) {
  return request('/api/rooms/availability', isRoomCreationAvailability, { signal })
}
