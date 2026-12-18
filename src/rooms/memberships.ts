import { listRooms } from './api/room-lists'
import type { Membership } from '../api'
import { guestSession, queryClient, roomsKey } from '../guest-session'

export function isActiveOwnedRoom(room: Membership) {
  return room.isOrganizer && room.closedAt === null
}

export const membershipOptions = (guest: string) => ({
  queryKey: roomsKey(guest),
  queryFn: ({ signal }: { signal: AbortSignal }) => guestSession.scoped(guest, (actor) => listRooms(actor, signal), signal),
})

export async function readMemberships(guest: string) {
  const options = membershipOptions(guest)
  // A wake request may have captured the list before the write committed.
  await queryClient.cancelQueries({ queryKey: options.queryKey, exact: true })
  return (await queryClient.fetchQuery({ ...options, staleTime: 0 })).rooms
}
