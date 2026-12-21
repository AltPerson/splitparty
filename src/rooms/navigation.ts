import type { MouseEvent } from 'react'
import { guestSession, queryClient } from '../identity/guest-session'

export const roomPath = (id: string) => `/rooms/${id}`
export const returnPath = (id: string) => `/#return-${id}`
export const financePath = (id: string) => `/#calculations-${id}`

export function recordRoomActivity(event: MouseEvent<HTMLAnchorElement>) {
  if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
  const guest = queryClient.getQueryData<string | null>(guestSession.options.queryKey)
  if (guest && navigator.onLine) void guestSession.recordActivity(guest).catch(() => undefined)
}
