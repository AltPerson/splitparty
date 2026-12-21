import { useCopy } from '../localization/language'
import { useEffect, useRef, useState } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import { roomSyncGuestProtocolPrefix, roomSyncProtocol } from '../../domain/room-sync'
import type { RoomOverview } from '../transport/api'
import { ApiError, roomReadRetryAt, sameRoomViewer } from '../transport/api'
import { guestSession, personalFinanceKey, queryClient, roomKey } from '../identity/guest-session'
import { useNotifications } from '../notifications/NotificationProvider'
import { recentlyChangedFreeProfile } from '../rooms/api/free-profiles'
import { roomActivity } from './room-activity'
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
  const { begin } = useNotifications()
  const scope = JSON.stringify([guest, room])
  const [view, setView] = useState<{ scope: string; status: RoomSyncStatus }>()
  const retry = useRef<() => void>(() => {})

  useEffect(() => {
    if (!enabled || !guest) return
    let disposed = false
    let live = false
    let liveEpoch = 0
    const overview = roomKey(guest, room)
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
        const before = !directCalculations && live && changedRevision !== undefined
          ? queryClient.getQueryState<RoomOverview>(overview) : undefined
        const epoch = liveEpoch
        await refreshRoomViews(queryClient, guest, room, active, changedRevision, directCalculations)
        if (!currentGuest()) throw new ApiError(409, 'identity_changed')
        if (!active() || epoch !== liveEpoch || changedRevision === undefined ||
            before?.status !== 'success' || before.fetchStatus !== 'idle' || !before.data) return
        const after = queryClient.getQueryState<RoomOverview>(overview)
        // Only attribute a single successful query update to this revision read.
        if (after?.status !== 'success' || after.fetchStatus !== 'idle' || !after.data ||
            after.dataUpdateCount !== before.dataUpdateCount + 1) return
        const viewer = after.data.room
        const activity = roomActivity(before.data, after.data, changedRevision, change => recentlyChangedFreeProfile(guest, room, change))
        if (activity) begin(guest, () => {
          const current = queryClient.getQueryState<RoomOverview>(overview)
          return active() && liveEpoch === epoch && current?.status === 'success' && Boolean(current.data &&
            current.data.room.closedAt === null && sameRoomViewer(viewer, current.data.room))
        })(activity.event, { person: activity.person, previousPerson: activity.previousPerson })
      },
      status: status => {
        live = status === 'live'
        if (!live) liveEpoch++
        setView({ scope, status })
      },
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
  }, [guest, room, enabled, scope, directCalculations, begin])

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
