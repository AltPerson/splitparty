import { useCopy } from './language'
import { useEffect, useRef, useState } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import { roomSyncGuestProtocolPrefix, roomSyncProtocol } from '../domain/room-sync'
import type { RoomOverview } from './api'
import { ApiError, roomReadRetryAt } from './api'
import { guestSession, personalFinanceKey, queryClient, roomKey } from './guest-session'
import { createRoomSync } from './room-sync'
import type { RoomSyncStatus } from './room-sync'

async function refetchActive(cache: QueryClient, queryKey: readonly string[], current: () => boolean) {
  if (!current()) return
  // Do not cancel a form's read or history reconciliation when an invalidation arrives.
  void cache.invalidateQueries({ queryKey, exact: true, refetchType: 'none' })
  const inFlight = cache.getQueryState(queryKey)?.fetchStatus === 'fetching'
  const read = () => cache.refetchQueries({ queryKey, exact: true, type: 'active' }, {
    cancelRefetch: false, throwOnError: true,
  })
  await read()
  // A query that started before subscription/event may contain an older snapshot.
  if (inFlight && current()) await read()
}

export async function refreshRoomViews(cache: QueryClient, guest: string, room: string, current = () => true,
  changedRevision?: number, directCalculations = false) {
  if (directCalculations) return refetchActive(cache, personalFinanceKey(guest, room), current)
  const overview = roomKey(guest, room)
  const state = cache.getQueryState<RoomOverview>(overview)
  const alreadyRead = changedRevision !== undefined && state?.status === 'success' && state.fetchStatus === 'idle' &&
    !state.isInvalidated && state.data?.syncRevision === changedRevision
  if (!alreadyRead) await refetchActive(cache, overview, current)
}

export function useRoomSync(guest: string | null, room: string, enabled: boolean, directCalculations = false) {
  const scope = JSON.stringify([guest, room])
  const [view, setView] = useState<{ scope: string; status: RoomSyncStatus }>()
  const retry = useRef<() => void>(() => {})

  useEffect(() => {
    if (!enabled || !guest) return
    let disposed = false
    const currentGuest = () => queryClient.getQueryData(guestSession.options.queryKey) === guest
    const active = () => !disposed && document.visibilityState === 'visible' && currentGuest()
    let controller: ReturnType<typeof createRoomSync> | undefined
    // StrictMode's setup/cleanup rehearsal must not briefly consume two subscriptions.
    const start = window.setTimeout(() => { controller = createRoomSync({
      active,
      online: () => navigator.onLine,
      retryAt: () => roomReadRetryAt(guest, room),
      connect: () => {
        const url = new URL(`/api/rooms/${room}/live`, window.location.href)
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
        return new WebSocket(url, [roomSyncProtocol, roomSyncGuestProtocolPrefix + guest])
      },
      read: async changedRevision => {
        if (!currentGuest()) throw new ApiError(409, 'identity_changed')
        await refreshRoomViews(queryClient, guest, room, active, changedRevision, directCalculations)
        if (!currentGuest()) throw new ApiError(409, 'identity_changed')
      },
      status: status => setView({ scope, status }),
    }) }, 0)
    const wake = () => controller?.wake()
    retry.current = () => controller?.retry()
    const events = ['focus', 'pageshow', 'online', 'offline'] as const
    for (const event of events) window.addEventListener(event, wake)
    document.addEventListener('visibilitychange', wake)
    return () => {
      disposed = true
      retry.current = () => {}
      window.clearTimeout(start)
      controller?.stop()
      for (const event of events) window.removeEventListener(event, wake)
      document.removeEventListener('visibilitychange', wake)
    }
  }, [guest, room, enabled, scope, directCalculations])

  return { status: enabled && view?.scope === scope ? view.status : 'idle' as RoomSyncStatus,
    retry: () => retry.current() }
}

export function RoomSyncNotice({ status, retry }: ReturnType<typeof useRoomSync>) {
  const copy = useCopy()
  if (status === 'idle' || status === 'connecting' || status === 'live') return null
  const message = status === 'offline' ? copy("Немає мережі. Кімната оновиться після відновлення зв’язку.", "You’re offline. The room will refresh when you reconnect.")
    : status === 'capacity' ? copy("Досягнуто ліміт вкладок з автооновленням. Закрий зайву вкладку або онови кімнату вручну.", "The limit for live-updating tabs has been reached. Close another tab or refresh the room manually.")
      : status === 'retrying' ? copy("Відновлюємо оновлення кімнати…", "Reconnecting room updates…")
        : copy("Не вдалося відновити автооновлення. Перевір актуальний стан кімнати.", "Could not reconnect live updates. Refresh to check the current room.")
  return <div className="surface form-stack room-sync-notice">
    <p role="status">{message}</p>
    {status !== 'offline' && <button className="button soft" type="button" onClick={retry}>{copy("Оновити кімнату", "Refresh room")}</button>}
  </div>
}
