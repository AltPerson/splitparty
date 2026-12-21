import { defaultRoomCurrency } from '../../../domain/room-currency'
import type { RoomCurrency } from '../../../domain/room-currency'
import { isMembership, request } from '../../transport/api'
import type { Membership } from '../../transport/api'
import { isInvitation } from './room-invitation'
import type { Invitation } from './room-invitation'

export type CreateRoomRequest = {
  name: string
  displayName: string
  currency?: RoomCurrency
}

type CreateRoomReceipt = Invitation & { room: Membership }

export function createRoom(guest: string, { name, displayName, currency = defaultRoomCurrency }: CreateRoomRequest) {
  function acceptsReceipt(value: unknown): value is CreateRoomReceipt {
    if (!isInvitation(value) || !('room' in value) || !isMembership(value.room)) return false
    const receivedCurrency = value.room.currency ?? defaultRoomCurrency
    return receivedCurrency === currency
  }

  return request('/api/rooms', acceptsReceipt, {
    guest,
    method: 'POST',
    body: { name, displayName, currency },
  })
}
