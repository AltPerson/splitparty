import { retainedRoomProfileLimit } from '../../../domain/room-capacity'
import { ApiError, isId, isRoomDetails, record, request, sameRoomViewer } from '../../transport/api'
import { activeSnapshot, asOverview, expenseRecoveryResponse, expensesPath } from '../../expenses/api/expenses'
import { completeHistoryPair } from '../../expenses/api/settlements'
import { knownCalculation, parseCalculation } from '../../expenses/api/calculations'
import type { ActiveSnapshot, Calculation, HistorySnapshot, RoomOverview, SettlementRound, RoomExpense } from '../../transport/api'

type RoomRead = { guest: string; roomId: string; signal?: AbortSignal }

export function readRoomDetails({ guest, roomId, signal, includeFinalizedCount }: RoomRead & { includeFinalizedCount?: boolean }) {
  const suffix = includeFinalizedCount ? '?include=finalizedCount' : ''
  return request(`/api/rooms/${encodeURIComponent(roomId)}${suffix}`, value => isRoomDetails(value, roomId), { guest, signal })
}

function freeProfileHint({ participants }: RoomOverview) {
  const free = participants.filter(profile => !profile.claimed)
  if (!free.length || free.length > retainedRoomProfileLimit || free.some(profile => typeof profile.canRemove !== 'boolean')) {
    return ''
  }
  const flags = free.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    .map(profile => Number(profile.canRemove)).join('')
  return '&free=' + flags
}

// A delta is valid for one viewer and at most one revision. Otherwise request a full snapshot.
function applyDelta(previous: RoomOverview, value: Record<string, unknown>) {
  const { room, participants, syncRevision: base } = previous
  if (base === undefined || value.baseRevision !== base || value.viewer !== room.participantId ||
      value.membershipVersion !== room.membershipVersion) return

  const { change, syncRevision, expenseUsage } = value
  let pending = previous.pending
  if (syncRevision === base + 1) {
    const payload = { expense: change }
    if (!record(change) || !isId(change.id) || !expenseRecoveryResponse(room.id, change.id)(payload)) return
    const { expense } = payload
    pending = pending.filter(item => item.id !== expense.id)
    if (expense.deletedAt === null && 'description' in expense) {
      pending.push(expense)
      pending.sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
    }
  } else if (syncRevision !== base || change !== null) return

  const snapshot = {
    details: { room, participants }, expenses: pending, syncRevision, expenseUsage, finalizedCount: previous.finalizedCount,
  }
  if (activeSnapshot(snapshot, room.id)) return snapshot
}

type OverviewRead = RoomRead & {
  previous?: RoomOverview
  includePersonal?: boolean
  activity?: boolean
  cachedPersonal?: Calculation
}

export async function readRoomOverview({
  guest, roomId, signal, previous, includePersonal, activity, cachedPersonal = previous?.personal,
}: OverviewRead): Promise<RoomOverview> {
  const hint = includePersonal ? knownCalculation(cachedPersonal, roomId, previous?.room.participantId) : ''
  const path = `${expensesPath(roomId)}?include=active${includePersonal ? '&personal=1' + hint : ''}` as const

  function overview(snapshot: ActiveSnapshot, payload: unknown): RoomOverview {
    const data = asOverview(snapshot)
    if (!includePersonal) return data
    const personal = record(payload) && parseCalculation(payload.personal, roomId, data.room.participantId, hint ? cachedPersonal : undefined)
    if (!personal || personal.rosterVersion !== data.room.rosterVersion ||
        personal.room.name !== data.room.name || personal.room.closedAt !== data.room.closedAt ||
        (cachedPersonal && cachedPersonal.participantId === personal.participantId && personal.revision < cachedPersonal.revision)) {
      throw new ApiError(502, 'invalid_response')
    }
    return { ...data, personal }
  }

  const conditional = previous?.room.id === roomId && previous.syncRevision !== undefined && !previous.expenseLoadError
  if (conditional) {
    const value = await request(`${path}&since=${previous.syncRevision}${freeProfileHint(previous)}`, record, { guest, signal, activity })
    if (activeSnapshot(value, roomId)) return overview(value, value)
    const snapshot = applyDelta(previous, value)
    if (snapshot) return overview(snapshot, value)
  }

  // Only the first request can carry explicit activity.
  const snapshot = await request(path, (value): value is ActiveSnapshot => activeSnapshot(value, roomId),
    { guest, signal, activity: !conditional && activity })
  return overview(snapshot, snapshot)
}

export async function readRoomHistory({ guest, roomId, previous, signal }: RoomRead & { previous?: HistorySnapshot }): Promise<HistorySnapshot> {
  const cached = previous?.guest === guest && previous.details.room.id === roomId &&
    previous.details.room.membershipVersion !== undefined &&
    completeHistoryPair(previous.rounds, previous.finalized, roomId, previous.finalizedCount) ? previous : undefined
  const hint = cached ? '&knownFinalized=' + cached.finalizedCount : ''
  type Wire = ActiveSnapshot & { rounds: SettlementRound[] | null; finalized: RoomExpense[] | null }
  const snapshot = await request(`${expensesPath(roomId)}?include=active${hint}&pairedHistory=1`,
    (value): value is Wire => {
      if (!activeSnapshot(value, roomId) || !('finalized' in value) || !('rounds' in value)) return false
      if (value.finalized === null && value.rounds === null) return cached?.finalizedCount === value.finalizedCount
      return completeHistoryPair(value.rounds, value.finalized, roomId, value.finalizedCount)
    }, { guest, signal })
  if (snapshot.rounds !== null && snapshot.finalized !== null) return { ...snapshot, guest, rounds: snapshot.rounds, finalized: snapshot.finalized }
  if (!cached || !sameRoomViewer(cached.details.room, snapshot.details.room)) {
    // A concurrent return/rebind can change generation without changing the immutable count.
    return readRoomHistory({ guest, roomId, signal })
  }
  return { ...snapshot, guest, rounds: cached.rounds, finalized: cached.finalized }
}
