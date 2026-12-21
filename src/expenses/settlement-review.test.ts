import { expect, it } from 'vitest'
import { newAllocationPolicy } from '../../domain/settlement'
import type { RoomExpense, SettlementRound } from '../transport/api'
import { reviewSettlement } from './settlement-review'

const first: RoomExpense = {
  id: 'first', description: 'Train', roomId: 'room', payerId: 'a', consumerIds: ['b'],
  createdByParticipantId: 'a', amount: 101, allocationPolicy: newAllocationPolicy,
  createdAt: 1, updatedAt: 1, deletedAt: null, settlementRoundId: null, revision: 1,
}
const second = { ...first, id: 'second' }
const original = [first, second]
const round: SettlementRound = {
  id: 'round', roomId: 'room', sequence: 1, finalizedByParticipantId: 'a', finalizedAt: 2, expenseCount: 2,
}
const finalized = original.map(item => ({ ...item, settlementRoundId: round.id }))

it('requires a single complete round with the reviewed revisions, regardless of order', () => {
  const current = { original, pending: [], finalized: [...finalized].reverse(), rounds: [round], closed: false }
  expect(reviewSettlement(current)).toMatchObject({ kind: 'sealed', round })
  expect(reviewSettlement({ ...current, original: [first, { ...second, revision: 2 }] }).kind).toBe('changed')
  expect(reviewSettlement({
    ...current, finalized: [finalized[0], { ...finalized[1], settlementRoundId: 'other' }],
    rounds: [{ ...round, expenseCount: 1 }, { ...round, id: 'other', expenseCount: 1, sequence: 2 }],
  }).kind).toBe('changed')
  expect(() => reviewSettlement({ ...current, finalized: [finalized[0]] })).toThrow('invalid_response')
})

it('distinguishes an unsettled selection, a closed room and a reload with only a marker', () => {
  const current = { original, pending: [...original, { ...first, id: 'later' }], finalized: [], rounds: [], closed: false }
  expect(reviewSettlement(current)).toMatchObject({ kind: 'pending', expenses: original })
  expect(reviewSettlement({ ...current, closed: true }).kind).toBe('changed')
  expect(reviewSettlement({ ...current, original: undefined })).toMatchObject({ kind: 'unknown', expenses: current.pending })
})
