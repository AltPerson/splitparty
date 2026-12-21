import { useRef } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ApiError, roomReadRetryAt, sameRoomViewer } from '../../transport/api'
import type { OverviewReceipt, RefreshOverview, RoomOverview } from '../../transport/api'
import { guestSession, personalFinanceKey, queryClient, roomKey, retryGuestRead } from '../../identity/guest-session'
import { useMounted } from '../../shared/hooks/use-mounted'
import { loadRoomOverview } from './load-room-overview'

function viewerScope(guest: string, { room }: RoomOverview) {
  return JSON.stringify([guest, room.id, room.participantId, room.membershipVersion, room.isOrganizer])
}

type RoomQuery = {
  guest: string | null
  roomId: string
  sessionPending: boolean
  refreshOnWake: boolean
}

export function useRoomOverview({ guest, roomId, sessionPending, refreshOnWake }: RoomQuery) {
  const mounted = useMounted()
  // Cache patches do not count as successful server reads for rename recovery.
  const successfulRoomReads = useRef(0)
  const historyFailure = useRef<unknown>(undefined)
  const visibleHistory = useRef<string | undefined>(undefined)
  const visiblePersonal = useRef<{ scope: string }>(undefined)
  const personalActivity = useRef<() => boolean>(undefined)
  const historyRequests = useRef(0)
  const nextReceipt = useRef<OverviewReceipt | undefined>(undefined)
  const singleAttemptRead = useRef(false)
  const canRefreshOnWake = () => refreshOnWake && guest !== null && roomReadRetryAt(guest, roomId) === undefined

  const query = useQuery({
    queryKey: roomKey(guest ?? '', roomId),
    enabled: guest !== null && !sessionPending,
    retry: (attempt, error) => !singleAttemptRead.current && retryGuestRead(attempt, error),
    refetchOnWindowFocus: canRefreshOnWake,
    refetchOnReconnect: canRefreshOnWake,
    queryFn: async ({ signal }) => {
      const currentGuest = guestSession.feedbackScope(guest)
      const data = await guestSession.scoped(guest ?? '', actor => {
        const previous = queryClient.getQueryData<RoomOverview>(roomKey(actor, roomId))
        const scope = previous && viewerScope(actor, previous)
        const personal = scope !== undefined && visiblePersonal.current?.scope === scope
        const history = historyRequests.current > 0 || (scope !== undefined && visibleHistory.current === scope)
        const activity = Boolean(personal && personalActivity.current?.())
        personalActivity.current = undefined

        return loadRoomOverview({
          guest: actor, roomId, signal, previous, receipt: nextReceipt.current, activity,
          view: personal ? 'personal' : history ? 'history' : 'active',
          onHistoryFailure: error => { historyFailure.current = error },
        })
      }, signal)
      signal.throwIfAborted()
      if (guest && data.personal && currentGuest()) {
        // Other authorized reads can reuse sealed pairs after the panel closes.
        queryClient.setQueryData(personalFinanceKey(guest, roomId), data.personal)
      }
      successfulRoomReads.current++
      return data
    },
  })
  const scope = guest && query.data ? viewerScope(guest, query.data) : undefined

  function showPersonal(open: boolean) {
    if (!scope) return
    const panel = { scope }
    visiblePersonal.current = open ? panel : undefined
    if (!open) return

    const sameGuest = guestSession.feedbackScope(guest)
    const href = window.location.href
    const currentPanel = () => mounted.current && window.location.href === href && visiblePersonal.current === panel && sameGuest()
    const onlineAtOpen = navigator.onLine
    const activity = () => onlineAtOpen && navigator.onLine && currentPanel()
    personalActivity.current = activity
    const result = query.refetch({ cancelRefetch: false })
    // A joined or paused query may never invoke the query function here.
    if (personalActivity.current === activity) personalActivity.current = undefined
    void result.then(outcome => {
      if (guest && currentPanel() && outcome.isSuccess &&
          viewerScope(guest, outcome.data) === scope && !outcome.data.personal) {
        // A read begun before the panel opened may need one passive follow-up.
        void query.refetch({ cancelRefetch: false })
      }
    })
  }

  function showHistory(open: boolean) {
    visibleHistory.current = open ? scope : undefined
    if (open) void query.refetch()
  }

  async function refreshHistory() {
    historyRequests.current++
    const result = await query.refetch({ throwOnError: true }).finally(() => { historyRequests.current-- })
    const history = result.data?.history
    if (!history || !query.data || !sameRoomViewer(history.details.room, query.data.room)) throw new ApiError(409, 'membership_changed')
    return history
  }

  const refresh: RefreshOverview = async (provided, options) => {
    nextReceipt.current = provided
    if (options) singleAttemptRead.current = true
    const result = await query.refetch({ throwOnError: true }).finally(() => {
      if (options) singleAttemptRead.current = false
      if (nextReceipt.current === provided) nextReceipt.current = undefined
    })
    if (!result.data) throw new ApiError(200, 'invalid_response')
    return result.data
  }

  return {
    query, scope, showPersonal, showHistory, refreshHistory, refresh,
    roomReadVersion: () => successfulRoomReads.current,
    readError: query.error === historyFailure.current ? undefined : query.error,
  }
}
