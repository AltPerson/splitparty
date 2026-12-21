import { defaultRoomCurrency, isRoomCurrency } from '../../domain/room-currency'
import { newParticipantName, newRoomLabel } from '../../domain/room-names'
import { apiError, exactKeys, newSecret, reply } from '../http/http-security'
import { isSessionLive } from './room-store'
import type { Session } from './room-store'
import { createRoom, creationAvailability, roomAllowance } from './create-room.store'
import { invitationView, roomView } from './room-views'

type CreateRoomRequest = {
  db: D1Database
  session: Session
  url: URL
  data: Record<string, unknown>
  dailyLimit: number | null
}

function parseCreation(data: Record<string, unknown>) {
  const hasCurrency = Object.hasOwn(data, 'currency')
  if (!exactKeys(data, 'name', 'displayName', ...(hasCurrency ? ['currency'] : []))) return

  const name = newRoomLabel(data.name)
  const profile = newParticipantName(data.displayName)
  const currency = hasCurrency ? data.currency : defaultRoomCurrency
  if (!name || !profile || !isRoomCurrency(currency)) return
  return { name, profile, currency }
}

function creationLimit(code: 'room_day_used' | 'room_creation_budget', resetAt: number | null) {
  const retryAfter = resetAt === null ? '0' : new Date(resetAt * 1000).toUTCString()
  return apiError(429, code, { 'Retry-After': retryAfter })
}

export async function handleCreateRoom({ db, session, url, data, dailyLimit }: CreateRoomRequest) {
  const input = parseCreation(data)
  if (!input) return apiError(400, 'invalid_body')

  const { name, profile, currency } = input
  const result = await createRoom(db, { session, name, profile, currency, token: newSecret(), dailyLimit })
  switch (result.kind) {
    case 'created':
      return reply({ room: roomView(result.room), ...invitationView(url, result.room) }, 201)
    case 'owner_conflict':
      return apiError(409, 'active_room_exists')
    case 'personal_limit': {
      const allowance = await roomAllowance(db, session)
      if (!allowance) return apiError(401, 'session_required')
      return creationLimit('room_day_used', allowance.resetAt)
    }
    case 'not_inserted': {
      // The session and shared budget both guard the insert, before the personal trigger runs.
      if (!await isSessionLive(db, session)) return apiError(401, 'session_required')
      const state = await creationAvailability(db, dailyLimit)
      return creationLimit('room_creation_budget', state.available ? null : state.resetAt)
    }
  }
}
