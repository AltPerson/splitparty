import { expenseAllocation, obligationsFromShares, type Expense } from './settlement'

// A departed participant can keep an existing role, never acquire a new one.
// Preserve input order because the confirmation digest includes the impact list.
export function departedExpenseImpact(
  snapshot: Expense, input: Omit<Expense, 'allocationPolicy'> | undefined,
  departed: readonly { id: string; displayName: string }[],
) {
  const impact = []
  if (!departed.length) return { kind: 'review', impact: [] } as const
  const oldAllocation = expenseAllocation(snapshot)
  const updatedExpense = input && { ...input, allocationPolicy: snapshot.allocationPolicy }
  const newAllocation = updatedExpense && expenseAllocation(updatedExpense)
  const oldTransfers = obligationsFromShares(snapshot.payerId, oldAllocation.shares)
  const newTransfers = updatedExpense && newAllocation ? obligationsFromShares(updatedExpense.payerId, newAllocation.shares) : []
  for (const { id, displayName } of departed) {
    const oldShare = oldAllocation.shares.find(({ participantId }) => participantId === id)?.amount
    const newShare = newAllocation ? newAllocation.shares.find(({ participantId }) => participantId === id)?.amount : undefined
    const wasPayer = snapshot.payerId === id
    const isPayer = input?.payerId === id
    if ((isPayer && !wasPayer) || (newShare !== undefined && oldShare === undefined)) {
      return { kind: 'invalid_participants' } as const
    }
    const oldCost = wasPayer ? oldAllocation.payerNetCost : oldShare
    const newCost = isPayer && newAllocation ? newAllocation.payerNetCost : newShare
    const oldReceivable = wasPayer ? snapshot.amount - oldAllocation.payerNetCost : 0
    const newReceivable = isPayer && input && newAllocation ? input.amount - newAllocation.payerNetCost : 0
    const related = ({ fromParticipantId, toParticipantId }: (typeof oldTransfers)[number]) => fromParticipantId === id || toParticipantId === id
    const beforePairs = oldTransfers.filter(related)
    const afterPairs = newTransfers.filter(related)
    if (wasPayer !== isPayer || (oldShare ?? 0) !== (newShare ?? 0) || (oldCost ?? 0) !== (newCost ?? 0) ||
      JSON.stringify(beforePairs) !== JSON.stringify(afterPairs)) {
      impact.push({ participantId: id, displayName, before: oldCost ?? 0, after: newCost ?? 0,
        receivingBefore: oldReceivable, receivingAfter: newReceivable, payerBefore: snapshot.payerId, payerAfter: input?.payerId ?? null,
        beforePairs, afterPairs })
    }
  }
  return { kind: 'review', impact } as const
}
