import { expenseObligations, type AllocationPolicy, type Expense } from './settlement'

export type PairContribution = {
  id: string
  description: string
  allocationPolicy: AllocationPolicy
  direction: 'outgoing' | 'incoming'
  amount: number
}
type SealedExpense = Expense & { id: string; description: string }

// Net only opposite obligations with the same peer. Keep the original shares,
// including both sides of a fully offset pair, for the expanded breakdown.
export function personalBalances(viewer: string, names: ReadonlyMap<string, string>, expenses: readonly SealedExpense[]) {
  const pairs = new Map<string, { balance: bigint; contributions: PairContribution[] }>()
  for (const expense of expenses) {
    if (![expense.payerId, ...expense.consumerIds].every(id => names.has(id))) {
      throw new Error('Unknown participant in sealed expense')
    }
    for (const { fromParticipantId, toParticipantId, amount } of expenseObligations(expense)) {
      if (fromParticipantId !== viewer && toParticipantId !== viewer) continue
      const outgoing = fromParticipantId === viewer
      const peer = outgoing ? toParticipantId : fromParticipantId
      const pair = pairs.get(peer) ?? { balance: 0n, contributions: [] }
      pair.balance += outgoing ? BigInt(amount) : -BigInt(amount)
      pair.contributions.push({
        id: expense.id, description: expense.description, allocationPolicy: expense.allocationPolicy,
        direction: outgoing ? 'outgoing' : 'incoming', amount,
      })
      pairs.set(peer, pair)
    }
  }

  return [...pairs].sort(([a], [b]) => a.localeCompare(b)).map(([id, { balance, contributions }]) => {
    const amount = Number(balance)
    if (!Number.isSafeInteger(amount)) throw new RangeError('Pair balance exceeds the safe integer range')
    return { peer: { id, name: names.get(id)! }, outgoing: Math.max(0, amount), incoming: Math.max(0, -amount), contributions }
  })
}
