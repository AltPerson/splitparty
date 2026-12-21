import { listRooms } from './api/room-lists'
import type { Membership } from '../transport/api'
import { formerRoomsKey, guestSession, queryClient, roomsKey } from '../identity/guest-session'

export function isActiveOwnedRoom(room: Membership) {
  return room.isOrganizer && room.closedAt === null
}

export const membershipOptions = (guest: string) => ({
  queryKey: roomsKey(guest),
  queryFn: ({ signal }: { signal: AbortSignal }) => guestSession.scoped(guest, (actor) => listRooms(actor, signal), signal),
})

export function refreshMembershipLists(guest: string) {
  // Invalidation alone can reuse an initial GET started before the write committed.
  for (const queryKey of [roomsKey(guest), formerRoomsKey(guest)]) {
    const filter = { queryKey, exact: true }
    // Start the replacement in the same turn so pending form checks follow it.
    // Default cancellation can resolve those checks with the previous cached list.
    void queryClient.cancelQueries(filter, { silent: true })
    void queryClient.invalidateQueries(filter)
  }
}

export async function readMemberships(guest: string) {
  const options = membershipOptions(guest)
  // A wake request may have captured the list before the write committed.
  await queryClient.cancelQueries({ queryKey: options.queryKey, exact: true })
  return (await queryClient.fetchQuery({ ...options, staleTime: 0 })).rooms
}
