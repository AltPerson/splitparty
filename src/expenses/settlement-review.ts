import { ApiError, type RoomExpense, type SettlementRound } from '../transport/api'
import { sameSettlementSelection } from './api/settlements'

export const selectionOf = (expenses: readonly RoomExpense[]) =>
  expenses.map(({ id, revision }) => ({ expenseId: id, expectedRevision: revision }))

export function groupHistory(expenses: readonly RoomExpense[], rounds: readonly SettlementRound[]) {
  const groups = new Map(rounds.map((round) => [round.id, { round, expenses: [] as RoomExpense[] }]))
  for (const expense of expenses) {
    if (expense.deletedAt !== null || expense.settlementRoundId === null) continue
    const group = groups.get(expense.settlementRoundId)
    if (!group) return
    group.expenses.push(expense)
  }
  const history = [...groups.values()]
  if (history.every(({ round, expenses }) => expenses.length === round.expenseCount)) return history
}

// A matching list of IDs is not enough. All reviewed revisions must be sealed
// in one round. The caller still verifies its immutable detail before reporting it.
export function reviewSettlement({
  original, pending, finalized, rounds, closed,
}: {
  original?: readonly RoomExpense[]
  pending: readonly RoomExpense[]
  finalized: readonly RoomExpense[]
  rounds: SettlementRound[]
  closed: boolean
}) {
  const current = [...pending, ...finalized]
  const history = groupHistory(current, rounds)
  if (!history) throw new ApiError(200, 'invalid_response')
  if (!original) {
    return { kind: 'unknown', expenses: current.filter(item => item.deletedAt === null), rounds } as const
  }
  const selection = selectionOf(original)
  const ids = new Set(selection.map(item => item.expenseId))
  const expenses = current.filter(item => ids.has(item.id))
  const linked = new Set(expenses.map(item => item.settlementRoundId))
  const visible = { expenses, rounds: rounds.filter(round => linked.has(round.id)) }
  const match = history.find(group => sameSettlementSelection(selection, selectionOf(group.expenses)))
  if (match) return { ...visible, kind: 'sealed', round: match.round, selection } as const

  const stillPending = !closed && sameSettlementSelection(selection, selectionOf(pending.filter(item => ids.has(item.id))))
  return { ...visible, kind: stillPending ? 'pending' : 'changed' } as const
}
