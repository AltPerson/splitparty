import { describe, expect, it } from 'vitest'
import { legacyAllocationPolicy, allocateExpenseShares, calculateRoundBalances,
  expenseAllocation, expenseObligations, newAllocationPolicy } from './settlement'
import { personalBalances } from './personal-balances'
import type { Expense, ParticipantBalance } from './settlement'

// Reconstruct each directed edge once from the actual per-viewer projection.
function viewerPairs(roster: string[], expenses: Expense[], viewer: string) {
  const names = new Map(roster.map(id => [id, id]))
  const entries = expenses.map((expense, i) => ({ ...expense, id: String(i), description: 'Expense ' + i }))
  return personalBalances(viewer, names, entries)
}

function outgoingEdges(roster: string[], expenses: Expense[]) {
  return [...roster].sort().flatMap(fromParticipantId => viewerPairs(roster, expenses, fromParticipantId)
    .filter(pair => pair.outgoing > 0)
    .map(({ peer, outgoing }) => ({ fromParticipantId, toParticipantId: peer.id, amount: outgoing })))
}

describe('payer-covered remainder', () => {
  const ids = ['ada', 'ben', 'cam', 'dan', 'ira', 'maya']
  const expense = (amount: number, consumerIds: string[], payerId = 'ada'): Expense =>
    ({ allocationPolicy: newAllocationPolicy, amount, consumerIds, payerId })

  it('distinguishes consumption, reimbursement and actual payer cost', () => {
    for (const [amount, count, payer, base, covered, receipts, cost] of [
      [10000, 3, 'ada', 3333, 1, 6666, 3334], [10000, 3, 'dan', 3333, 1, 9999, 1],
      [10000, 6, 'ada', 1666, 4, 8330, 1670], [1, 3, 'dan', 0, 1, 0, 1],
      [250000, 1, 'ada', 250000, 0, 0, 250000], [250000, 1, 'dan', 250000, 0, 250000, 0],
    ] as const) {
      const entry = expense(amount, ids.slice(0, count), payer)
      const allocation = expenseAllocation(entry)
      expect(allocation).toMatchObject({ base, covered, payerNetCost: cost })
      expect(allocation.shares.map(({ amount }) => amount)).toEqual(Array(count).fill(base))
      expect(expenseObligations(entry).reduce((sum, { amount }) => sum + amount, 0)).toBe(receipts)
    }
    expect(() => expenseAllocation(expense(1.5, ['ada']))).toThrow()
    expect(() => expenseAllocation(expense(1, ['ada', 'ada']))).toThrow()
    expect(() => Reflect.apply(expenseAllocation, undefined, [{ ...expense(3, ['ada']), allocationPolicy: 'future_unimplemented' }]))
      .toThrow('Invalid expense allocation policy')
  })

  it('conserves mixed-policy money at all tested sizes, including zero shares and the API maximum', () => {
    const roster = Array.from({ length: 55 }, (_, index) => 'p' + String(index).padStart(2, '0'))
    for (const count of [1, 2, 3, 6, 10, 30, 54]) {
      for (const amount of [1, count, count + 1, 10000, 100_000_000]) {
        const consumers = roster.slice(0, count)
        for (const payer of [consumers[0], roster[54]]) {
          const entry = expense(amount, consumers, payer)
          const { covered, payerNetCost, shares } = expenseAllocation(entry)
          const edges = expenseObligations(entry)
          expect(shares.reduce((total, share) => total + share.amount, covered)).toBe(amount)
          expect(edges.reduce((total, edge) => total + edge.amount, payerNetCost)).toBe(amount)
          expect(expenseAllocation({ ...entry, consumerIds: [...consumers].reverse() })).toEqual(expenseAllocation(entry))
          const mixed: Expense[] = [entry, { ...entry, allocationPolicy: legacyAllocationPolicy }]
          const snapshot = calculateRoundBalances(roster, mixed)
          const net = new Map(roster.map((participantId) => [participantId, 0]))
          for (const { fromParticipantId, toParticipantId, amount } of outgoingEdges(roster, mixed)) {
            net.set(fromParticipantId, net.get(fromParticipantId)! - amount)
            net.set(toParticipantId, net.get(toParticipantId)! + amount)
          }
          expect(snapshot).toEqual(roster.map((participantId) =>
            ({ participantId, balance: net.get(participantId) })))
        }
      }
    }
  })
})

const participants = ['max', 'vlad']
const maxAmount = Number.MAX_SAFE_INTEGER

function snapshot(max: number, vlad: number): readonly ParticipantBalance[] {
  return [{ participantId: 'max', balance: max }, { participantId: 'vlad', balance: vlad }]
}

describe('allocateExpenseShares', () => {
  it('allocates remainder kopecks in ID order and allows zero shares', () => {
    const consumerIds = Object.freeze(['zoe', 'vlad', 'ann'])
    const expense: Expense = { allocationPolicy: legacyAllocationPolicy, payerId: 'vlad', consumerIds, amount: 2 }
    expect(allocateExpenseShares(expense)).toEqual([
      { participantId: 'ann', amount: 1 }, { participantId: 'vlad', amount: 1 }, { participantId: 'zoe', amount: 0 },
    ])
    expect(consumerIds).toEqual(['zoe', 'vlad', 'ann'])
  })

  it('reconciles displayed shares and original obligations with the complete round', () => {
    const roster = ['alex', 'dan', 'maya', 'nina']
    const expenses: Expense[] = [
      { allocationPolicy: legacyAllocationPolicy, payerId: 'nina', consumerIds: ['nina', 'maya', 'dan', 'alex'], amount: 30_001 },
      { allocationPolicy: legacyAllocationPolicy, payerId: 'alex', consumerIds: ['maya', 'dan'], amount: 1_801 },
    ]
    const obligations = expenses.flatMap((expense) => {
      const shares = allocateExpenseShares(expense)
      expect(shares.reduce((sum, share) => sum + share.amount, 0)).toBe(expense.amount)
      return shares.filter(({ participantId, amount }) => participantId !== expense.payerId && amount > 0)
        .map(({ participantId, amount }) => ({ fromParticipantId: participantId, toParticipantId: expense.payerId, amount }))
    })
    const round = calculateRoundBalances(roster, expenses)
    expect(round).toEqual([
      { participantId: 'alex', balance: -5_700 }, { participantId: 'dan', balance: -8_401 },
      { participantId: 'maya', balance: -8_400 }, { participantId: 'nina', balance: 22_501 },
    ])
    expect(obligations).toEqual(expenses.flatMap(expenseObligations))
  })
})

describe('calculateRoundBalances', () => {
  it('shares an expense equally, including the payer', () => {
    const expenses: Expense[] = [{ allocationPolicy: legacyAllocationPolicy, payerId: 'vlad', consumerIds: participants, amount: 2_000 }]
    expect(calculateRoundBalances(participants, expenses)).toEqual(snapshot(-1_000, 1_000))
  })

  it('allows the payer to be excluded from consumption', () => {
    const expenses: Expense[] = [{ allocationPolicy: legacyAllocationPolicy, payerId: 'vlad', consumerIds: ['max'], amount: 2_000 }]
    expect(calculateRoundBalances(participants, expenses)).toEqual(snapshot(-2_000, 2_000))
  })

  it('distributes all 10,000 kopecks in participant ID order', () => {
    expect(calculateRoundBalances(['zoe', 'max', 'vlad'], [
      { allocationPolicy: legacyAllocationPolicy, payerId: 'vlad', consumerIds: ['zoe', 'vlad', 'max'], amount: 10_000 },
    ])).toEqual([
      { participantId: 'max', balance: -3_334 },
      { participantId: 'vlad', balance: 6_667 },
      { participantId: 'zoe', balance: -3_333 },
    ])
  })

  it('nets multiple expenses with different payers and consumers', () => {
    expect(calculateRoundBalances(['zoe', 'vlad', 'max', 'ann'], [
      { allocationPolicy: legacyAllocationPolicy, payerId: 'vlad', consumerIds: ['max', 'zoe'], amount: 6_001 },
      { allocationPolicy: legacyAllocationPolicy, payerId: 'max', consumerIds: ['max', 'vlad', 'zoe'], amount: 3_000 },
      { allocationPolicy: legacyAllocationPolicy, payerId: 'zoe', consumerIds: ['vlad'], amount: 1_000 },
    ])).toEqual([
      { participantId: 'ann', balance: 0 },
      { participantId: 'max', balance: -1_001 },
      { participantId: 'vlad', balance: 4_001 },
      { participantId: 'zoe', balance: -3_000 },
    ])
  })

  it.each([0, -1, 1.25, maxAmount + 1, NaN, Infinity])('rejects invalid amount %s', (amount) => {
    const expense: Expense = { allocationPolicy: legacyAllocationPolicy, payerId: 'max', consumerIds: ['vlad'], amount }
    expect(() => calculateRoundBalances(participants, [expense])).toThrow(/positive safe integer/)
  })

  it('rejects missing amounts, duplicate or blank IDs, and invalid expense references', () => {
    const expense: Expense = { allocationPolicy: legacyAllocationPolicy, payerId: 'max', consumerIds: ['vlad'], amount: 100 }
    // @ts-expect-error Exercise a missing amount at runtime.
    expect(() => calculateRoundBalances(participants, [{ allocationPolicy: legacyAllocationPolicy, payerId: 'max', consumerIds: ['vlad'] }]))
      .toThrow(/positive safe integer/)
    expect(() => calculateRoundBalances(['max', 'max'], [])).toThrow(/Duplicate participant/)
    expect(() => calculateRoundBalances([' '], [])).toThrow(/nonblank/)
    expect(() => calculateRoundBalances(participants, [{ ...expense, consumerIds: [] }]))
      .toThrow(/at least one consumer/)
    expect(() => calculateRoundBalances(participants, [{ ...expense, consumerIds: ['vlad', 'vlad'] }]))
      .toThrow(/Duplicate expense consumer/)
    expect(() => calculateRoundBalances(participants, [{ ...expense, payerId: 'unknown' }]))
      .toThrow(/Unknown participant/)
    expect(() => calculateRoundBalances(participants, [{ ...expense, consumerIds: ['unknown'] }]))
      .toThrow(/Unknown participant/)
  })

  it('splits the largest safe amount exactly and rejects unsafe output balances', () => {
    const expense: Expense = { allocationPolicy: legacyAllocationPolicy, payerId: 'vlad', consumerIds: ['max', 'zoe', 'ann'], amount: maxAmount }
    const roster = ['max', 'zoe', 'ann', 'vlad']
    expect(calculateRoundBalances(roster, [expense])).toEqual([
      { participantId: 'ann', balance: -3_002_399_751_580_331 },
      { participantId: 'max', balance: -3_002_399_751_580_330 },
      { participantId: 'vlad', balance: maxAmount },
      { participantId: 'zoe', balance: -3_002_399_751_580_330 },
    ])
    expect(() => calculateRoundBalances(roster, [expense, expense])).toThrow(/safe integer range/)
  })
})

describe('personalBalances', () => {
  const roster = ['bogdan', 'ola', 'maya', 'danylo']
  const expenses: Expense[] = [
    { allocationPolicy: legacyAllocationPolicy, payerId: 'ola', consumerIds: roster, amount: 300_000 },
    { allocationPolicy: legacyAllocationPolicy, payerId: 'bogdan', consumerIds: ['maya', 'danylo'], amount: 18_000 },
  ]
  const transfer = (fromParticipantId: string, toParticipantId: string, amount: number) => ({ fromParticipantId, toParticipantId, amount })

  it('keeps obligations to each original payer independent', () => {
    const result = outgoingEdges(roster, expenses)
    expect(result).toHaveLength(5)
    expect(result).toEqual(expect.arrayContaining([
      transfer('bogdan', 'ola', 75_000), transfer('danylo', 'bogdan', 9_000), transfer('maya', 'bogdan', 9_000),
      transfer('danylo', 'ola', 75_000), transfer('maya', 'ola', 75_000),
    ]))
    const pairs = viewerPairs(roster, expenses, 'bogdan')
    expect(pairs.reduce((sum, pair) => sum + pair.outgoing, 0)).toBe(75_000)
    expect(pairs.reduce((sum, pair) => sum + pair.incoming, 0)).toBe(18_000)
  })

  it('preserves both contributions when opposite purchases cancel out and omits unrelated peers', () => {
    const first: Expense = { allocationPolicy: newAllocationPolicy, payerId: 'ola', consumerIds: ['bogdan'], amount: 100 }
    const second = { ...first, payerId: 'bogdan', consumerIds: ['ola'] }
    const other = { ...first, payerId: 'danylo', consumerIds: ['maya'] }
    const pairs = viewerPairs(roster, [first, second, other], 'bogdan')
    expect(pairs).toMatchObject([{
      peer: { id: 'ola' }, incoming: 0, outgoing: 0,
      contributions: [{ id: '0', direction: 'outgoing', amount: 100 }, { id: '1', direction: 'incoming', amount: 100 }],
    }])
  })

  it('offsets opposite obligations and keeps exact remainders across rounds', () => {
    const later: Expense = { allocationPolicy: legacyAllocationPolicy, payerId: 'bogdan', consumerIds: ['ola', 'bogdan', 'maya'], amount: 3002 }
    const costs = [...expenses, later]
    const result = outgoingEdges(roster, costs)
    expect(result).toContainEqual(transfer('bogdan', 'ola', 74_000))
    expect(result).toContainEqual(transfer('maya', 'bogdan', 10_001))
    expect(outgoingEdges([...roster].reverse(), [...costs].reverse())).toEqual(result)
    expect(outgoingEdges(roster, [{ allocationPolicy: legacyAllocationPolicy, payerId: 'ola', consumerIds: ['bogdan', 'ola'], amount: 1 }]))
      .toEqual([transfer('bogdan', 'ola', 1)])
  })

  it('allows a cycle to remain despite zero signed totals', () => {
    const edges = [transfer('bogdan', 'ola', 1), transfer('ola', 'maya', 1), transfer('maya', 'bogdan', 1)]
    const costs = edges.map<Expense>(({ fromParticipantId, toParticipantId }) => ({ allocationPolicy: legacyAllocationPolicy, payerId: toParticipantId, consumerIds: [fromParticipantId], amount: 1 }))
    expect(outgoingEdges(roster, costs)).toEqual(expect.arrayContaining(edges))
    expect(calculateRoundBalances(roster, costs).map(({ balance }) => balance)).toEqual([0, 0, 0, 0])
  })

  it('retains exact intermediates, rejecting unsafe pair totals and invalid references', () => {
    const large: Expense = { allocationPolicy: legacyAllocationPolicy, payerId: 'ola', consumerIds: ['bogdan'], amount: maxAmount }
    const opposite = { ...large, payerId: 'bogdan', consumerIds: ['ola'] }
    expect(outgoingEdges(roster, [large, large, opposite])).toEqual([transfer('bogdan', 'ola', maxAmount)])
    expect(() => outgoingEdges(roster, [large, large])).toThrow(/safe integer range/)
    expect(() => outgoingEdges(roster, [{ ...large, consumerIds: ['unknown'] }])).toThrow(/Unknown participant/)
  })

  it('preserves zero-sum balances and settles generated cases under input permutations', () => {
    const roster = ['ann', 'max', 'vlad', 'zoe', 'Іра']
    for (let seed = 0; seed < 50; seed++) {
      const expenses: Expense[] = roster.map((payerId, index) => ({
        allocationPolicy: legacyAllocationPolicy,
        payerId,
        consumerIds: roster.filter((_, consumer) => (seed + index + consumer) % 3 !== 0),
        amount: (seed * 13 + index * 7) % 97 + 1,
      }))
      const first = calculateRoundBalances(roster, expenses)
      const second = calculateRoundBalances(roster, expenses.slice(0, 2))
      const combined = calculateRoundBalances(roster, [...expenses, ...expenses.slice(0, 2)])
      const reorderedExpenses = [...expenses].reverse().map((expense) => ({
        ...expense, consumerIds: [...expense.consumerIds].reverse(),
      }))
      expect(calculateRoundBalances([...roster].reverse(), reorderedExpenses)).toEqual(first)
      for (const balances of [first, second, combined]) {
        expect(balances.reduce((sum, row) => sum + row.balance, 0)).toBe(0)
      }
      const remaining = new Map(combined.map(({ participantId, balance }) => [participantId, balance]))
      for (const { fromParticipantId, toParticipantId, amount } of outgoingEdges(roster, [...expenses, ...expenses.slice(0, 2)])) {
        expect(Number.isSafeInteger(amount)).toBe(true)
        expect(amount).toBeGreaterThan(0)
        remaining.set(fromParticipantId, (remaining.get(fromParticipantId) ?? NaN) + amount)
        remaining.set(toParticipantId, (remaining.get(toParticipantId) ?? NaN) - amount)
      }
      expect([...remaining.values()]).toEqual([0, 0, 0, 0, 0])
    }
  })
})
