import { ApiError, sameRoomViewer } from '../../transport/api'
import { asOverview } from '../../expenses/api/expenses'
import type { Calculation, OverviewReceipt, RoomOverview } from '../../transport/api'
import { personalFinanceKey, queryClient, roomKey } from '../../identity/guest-session'
import { canRetryRead } from '../../shared/feedback/route-failure'
import { readRoomDetails, readRoomHistory, readRoomOverview } from '../api/room-overview'

type OverviewRequest = {
  guest: string
  roomId: string
  signal: AbortSignal
  previous?: RoomOverview
  receipt?: OverviewReceipt
  view: 'active' | 'history' | 'personal'
  activity: boolean
  onHistoryFailure: (error: unknown) => void
}

export function roomChildQueries(prefix: ReturnType<typeof roomKey>) {
  return { queryKey: prefix, predicate: (entry: { queryKey: readonly unknown[] }) => entry.queryKey.length > prefix.length }
}

function olderRoomSnapshot(incoming: RoomOverview, current?: RoomOverview) {
  if (!current) return false
  if (incoming.syncRevision !== undefined && current.syncRevision !== undefined && incoming.syncRevision < current.syncRevision) return true
  if ((incoming.room.membershipVersion ?? 0) < (current.room.membershipVersion ?? 0) ||
      (incoming.room.nameRevision ?? 0) < (current.room.nameRevision ?? 0) ||
      (incoming.room.rosterVersion ?? 0) < (current.room.rosterVersion ?? 0) ||
      incoming.finalizedCount < current.finalizedCount ||
      (current.room.closedAt !== null && incoming.room.closedAt === null)) return true
  const revisions = new Map(current.pending.map(expense => [expense.id, expense.revision]))
  return incoming.pending.some(expense => (revisions.get(expense.id) ?? 0) > expense.revision)
}

function canLoadDetails(error: unknown): error is ApiError {
  return error instanceof ApiError && (canRetryRead(error) ||
    error.code === 'financial_client_update_required' || error.code === 'invalid_financial_protocol')
}

export async function loadRoomOverview({
  guest, roomId, signal, previous, receipt, view, activity, onHistoryFailure,
}: OverviewRequest): Promise<RoomOverview> {
  const key = roomKey(guest, roomId)
  const current = () => queryClient.getQueryData<RoomOverview>(key)

  async function read({ activity = false } = {}): Promise<RoomOverview> {
    if (view !== 'history') {
      const includePersonal = view === 'personal'
      const cachedPersonal = includePersonal ? queryClient.getQueryData<Calculation>(personalFinanceKey(guest, roomId)) : undefined
      return readRoomOverview({ guest, roomId, signal, previous, includePersonal, activity, cachedPersonal })
    }

    const latest = current()
    const cached = latest?.history
    const history = await readRoomHistory({
      guest, roomId, signal, previous: cached && sameRoomViewer(cached.details.room, latest.room) ? cached : undefined,
    }).catch(error => {
      if (!signal.aborted) onHistoryFailure(error)
      throw error
    })
    return { ...asOverview(history), history }
  }

  const canUseReceipt = view === 'active' && receipt && previous === receipt.previous &&
    queryClient.getQueryState(key)?.dataUpdateCount === receipt.readCount &&
    sameRoomViewer(receipt.snapshot.room, previous.room)

  // Resolve the fallback chain before checking for cache patches queued alongside a receipt.
  const initial = canUseReceipt ? Promise.resolve(receipt.snapshot) : read({ activity })
  let data: RoomOverview = await initial.catch(async error => {
    // Keep a first visit usable if only the financial read failed.
    if (previous || signal.aborted || !canLoadDetails(error)) throw error
    const details = await readRoomDetails({ guest, roomId, signal, includeFinalizedCount: true })
    if (details.finalizedCount === undefined) throw error
    return { ...details, pending: [], finalizedCount: details.finalizedCount, expenseLoadError: error }
  })

  // Reconcile once, passively. Never overwrite a second concurrent change.
  const known = current()
  if (previous !== known || olderRoomSnapshot(data, known)) {
    data = await read()
    if (current() !== known || olderRoomSnapshot(data, known)) throw new ApiError(409, 'membership_changed')
  }

  signal.throwIfAborted()
  if (known && !sameRoomViewer(known.room, data.room)) {
    const filter = roomChildQueries(key)
    await queryClient.cancelQueries(filter)
    if (!signal.aborted) queryClient.removeQueries(filter)
  }
  if (!data.history && known?.history && sameRoomViewer(data.room, known.history.details.room)) {
    // The sealed pair keeps its own count, even if the active count has advanced.
    return { ...data, history: known.history }
  }
  return data
}
