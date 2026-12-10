export const legacyAllocationPolicy = 'legacy_id_v1'
export const newAllocationPolicy = 'payer_remainder_v1'
export type AllocationPolicy = typeof legacyAllocationPolicy | typeof newAllocationPolicy

export function isAllocationPolicy(value: unknown): value is AllocationPolicy {
  return value === legacyAllocationPolicy || value === newAllocationPolicy
}

export function requireAllocationPolicy(value: unknown): AllocationPolicy {
  if (!isAllocationPolicy(value)) throw new Error('Invalid expense allocation policy')
  return value
}

export interface Expense {
  readonly allocationPolicy: AllocationPolicy
  readonly payerId: string
  readonly consumerIds: readonly string[]
  readonly amount: number
}

export interface ParticipantBalance {
  readonly participantId: string
  readonly balance: number
}

export interface ExpenseShare {
  readonly participantId: string
  readonly amount: number
}

export interface Transfer {
  readonly fromParticipantId: string
  readonly toParticipantId: string
  readonly amount: number
}

function positiveAmount(amount: number): bigint {
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    throw new RangeError('Amount must be a positive safe integer in kopecks')
  }
  return BigInt(amount)
}

function validateParticipantId(participantId: string) {
  if (typeof participantId !== 'string' || participantId.trim() === '') {
    throw new TypeError('Participant ID must be a nonblank string')
  }
}

function emptyBalances(participantIds: readonly string[]): Map<string, bigint> {
  const balances = new Map<string, bigint>()
  for (const participantId of participantIds) {
    validateParticipantId(participantId)
    if (balances.has(participantId)) throw new Error(`Duplicate participant: ${participantId}`)
    balances.set(participantId, 0n)
  }
  return balances
}

function addBalance(balances: Map<string, bigint>, participantId: string, change: bigint) {
  const balance = balances.get(participantId)
  if (balance === undefined) throw new Error(`Unknown participant: ${participantId}`)
  balances.set(participantId, balance + change)
}

function orderedSnapshot(balances: ReadonlyMap<string, bigint>): readonly ParticipantBalance[] {
  return [...balances.keys()].sort().map((participantId) => {
    const balance = Number(balances.get(participantId))
    if (!Number.isSafeInteger(balance)) throw new RangeError('Balance exceeds the safe integer range')
    return { participantId, balance }
  })
}

/** Allocate consumption and the payer's own cost in integer kopecks. */
export function expenseAllocation({ amount, payerId, consumerIds, allocationPolicy }: Expense) {
  const paid = positiveAmount(amount)
  const legacy = requireAllocationPolicy(allocationPolicy) === legacyAllocationPolicy
  if (!Array.isArray(consumerIds) || consumerIds.length === 0) {
    throw new Error('An expense must have at least one consumer')
  }
  if (new Set(consumerIds).size !== consumerIds.length) throw new Error('Duplicate expense consumer')

  const count = BigInt(consumerIds.length)
  const share = paid / count
  const remainder = paid % count
  const covered = legacy ? 0 : Number(remainder)
  const shares: readonly ExpenseShare[] = [...consumerIds].sort().map((participantId, index) => {
    validateParticipantId(participantId)
    return { participantId, amount: Number(legacy && BigInt(index) < remainder ? share + 1n : share) }
  })
  const payerNetCost = (shares.find(({ participantId }) => participantId === payerId)?.amount ?? 0) + covered
  return { shares, base: Number(share), remainder: Number(remainder), covered, payerNetCost }
}

export function allocateExpenseShares(expense: Expense) {
  return expenseAllocation(expense).shares
}

/** Calculate one round in UAH kopecks using the same shares shown in the expense breakdown. */
export function calculateRoundBalances(
  participantIds: readonly string[],
  expenses: readonly Expense[],
): readonly ParticipantBalance[] {
  const balances = emptyBalances(participantIds)
  for (const expense of expenses) {
    const { shares, covered } = expenseAllocation(expense)
    addBalance(balances, expense.payerId, BigInt(expense.amount - covered))
    for (const { participantId, amount } of shares) {
      addBalance(balances, participantId, -BigInt(amount))
    }
  }
  return orderedSnapshot(balances)
}

/** The nonzero shares owed to the payer of one expense. */
export function expenseObligations(expense: Expense): readonly Transfer[] {
  return allocateExpenseShares(expense)
    .filter(({ participantId, amount }) => participantId !== expense.payerId && amount > 0)
    .map(({ participantId, amount }) => ({ fromParticipantId: participantId, toParticipantId: expense.payerId, amount }))
}

/** Net sealed expenses within each participant pair. */
export function bilateralTransfers(
  participantIds: readonly string[], expenses: readonly Expense[],
): readonly Transfer[] {
  const known = emptyBalances(participantIds)
  const pairs = new Map<string, Map<string, bigint>>()
  const requireParticipant = (id: string) => {
    if (!known.has(id)) throw new Error(`Unknown participant: ${id}`)
  }
  function apply({ fromParticipantId: from, toParticipantId: to, amount }: Transfer) {
    requireParticipant(from)
    requireParticipant(to)
    if (from === to) throw new Error('Transfers must be between distinct participants')
    const change = positiveAmount(amount)
    const [first, second] = from < to ? [from, to] : [to, from]
    let peers = pairs.get(first)
    if (!peers) pairs.set(first, peers = new Map())
    peers.set(second, (peers.get(second) ?? 0n) + (from === first ? change : -change))
  }
  for (const expense of expenses) {
    requireParticipant(expense.payerId)
    expense.consumerIds.forEach(requireParticipant)
    for (const obligation of expenseObligations(expense)) apply(obligation)
  }

  const transfers: Transfer[] = []
  for (const first of [...pairs.keys()].sort()) {
    const peers = pairs.get(first)!
    for (const second of [...peers.keys()].sort()) {
      const balance = peers.get(second)!
      if (balance === 0n) continue
      const amount = Number(balance > 0n ? balance : -balance)
      if (!Number.isSafeInteger(amount)) throw new RangeError('Pair balance exceeds the safe integer range')
      transfers.push(balance > 0n ? { fromParticipantId: first, toParticipantId: second, amount }
        : { fromParticipantId: second, toParticipantId: first, amount })
    }
  }
  return transfers
}

export function personalTransfers(transfers: readonly Transfer[], participantId: string) {
  const outgoingTransfers = transfers.filter((transfer) => transfer.fromParticipantId === participantId)
  const incomingTransfers = transfers.filter((transfer) => transfer.toParticipantId === participantId)
  function total(rows: readonly Transfer[]) {
    const amount = rows.reduce((sum, row) => sum + row.amount, 0)
    if (!Number.isSafeInteger(amount)) throw new RangeError('Personal transfer total exceeds the safe integer range')
    return amount
  }
  return { outgoingTransfers, incomingTransfers, outgoingTotal: total(outgoingTransfers), incomingTotal: total(incomingTransfers) }
}
