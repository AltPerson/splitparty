import { expect, it } from 'vitest'
import { departedExpenseImpact } from './expense-impact'
import { newAllocationPolicy, type Expense } from './settlement'

const before: Expense = { amount: 101, consumerIds: ['b', 'c'], payerId: 'a', allocationPolicy: newAllocationPolicy }
const former = [{ id: 'b', displayName: 'B' }, { id: 'a', displayName: 'A' }]

it('records changed debts in roster order including the payer remainder after deletion', () => {
  const transfer = { fromParticipantId: 'b', toParticipantId: 'a', amount: 50 }
  const deletion = departedExpenseImpact(before, undefined, former)
  expect(deletion).toMatchObject({ kind: 'review', impact: [
    { participantId: 'b', before: 50, after: 0, beforePairs: [transfer], afterPairs: [], payerAfter: null },
    { participantId: 'a', before: 1, after: 0, receivingBefore: 100, receivingAfter: 0 },
  ] })
  expect(departedExpenseImpact(before, before, former)).toEqual({ kind: 'review', impact: [] })
})

it('rejects new roles and flags a change of creditor even at the same amount', () => {
  const replacement = { ...before, payerId: 'c' }
  expect(departedExpenseImpact(before, replacement, former)).toMatchObject({
    kind: 'review', impact: [expect.objectContaining({ participantId: 'b', before: 50, after: 50, payerAfter: 'c' }), expect.anything()],
  })
  for (const change of [{ ...before, payerId: 'b' }, { ...before, consumerIds: ['b', 'a'] }]) {
    expect(departedExpenseImpact(before, change, former)).toEqual({ kind: 'invalid_participants' })
  }
})
