import type { MouseEventHandler } from 'react'
import { guestSession, queryClient } from '../guest-session'

export const roomPath = (id: string) => `/rooms/${id}`
export const returnPath = (id: string) => `/#return-${id}`
export const financePath = (id: string) => `/#calculations-${id}`
export type Navigate = (path: string, replace?: boolean) => void

export function navigateLink(navigate: Navigate): MouseEventHandler<HTMLAnchorElement> {
  return event => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    const { pathname, search, hash } = event.currentTarget
    const guest = queryClient.getQueryData<string | null>(guestSession.options.queryKey)
    if (guest && navigator.onLine) void guestSession.recordActivity(guest).catch(() => undefined)
    navigate(pathname + search + hash)
  }
}
