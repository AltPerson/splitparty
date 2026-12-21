import { expenseDescription, maxExpenseAmount } from '../../../domain/expense-input'
import { isAllocationPolicy, type AllocationPolicy, type Transfer } from '../../../domain/settlement'
import { exactKeys, isId, isRoomDetails, record, request, timestamp } from '../../transport/api'
import type {
  ActiveSnapshot, DepartedImpact, ExpenseFields, ExpenseTombstone, RoomExpense, RoomIntent, RoomOverview,
} from '../../transport/api'

function roomExpense(value: unknown, roomId: string): value is RoomExpense {
  return record(value) && isId(value.id) && isId(value.roomId) && value.roomId === roomId &&
    typeof value.description === 'string' && expenseDescription(value.description) === value.description &&
    timestamp(value.amount) && value.amount > 0 && value.amount <= maxExpenseAmount &&
    isAllocationPolicy(value.allocationPolicy) &&
    isId(value.payerId) && isId(value.createdByParticipantId) &&
    Array.isArray(value.consumerIds) && value.consumerIds.length > 0 &&
    value.consumerIds.every(isId) && new Set(value.consumerIds).size === value.consumerIds.length &&
    timestamp(value.revision) && value.revision > 0 && timestamp(value.createdAt) &&
    timestamp(value.updatedAt) && value.updatedAt >= value.createdAt &&
    (value.deletedAt === null || timestamp(value.deletedAt)) &&
    (value.settlementRoundId === null || (isId(value.settlementRoundId) && value.deletedAt === null))
}

export const expensesPath = (roomId: string) => `/api/rooms/${encodeURIComponent(roomId)}/expenses` as const
const expensePath = (roomId: string, id: string) => `${expensesPath(roomId)}/${encodeURIComponent(id)}` as const

export function expenseResponse(roomId: string, expected: { id: string } | { allocationPolicy: AllocationPolicy; creatorId: string }) {
  return (value: unknown): value is { expense: RoomExpense } => {
    if (!record(value) || !roomExpense(value.expense, roomId)) return false
    const expense = value.expense
    const matches = 'id' in expected
      ? expense.id === expected.id
      : expense.allocationPolicy === expected.allocationPolicy &&
        expense.createdByParticipantId === expected.creatorId && expense.deletedAt === null
    return matches && checkAndRememberPolicies([expense])
  }
}

const expenseTombstone = (roomId: string, id: string) =>
  (value: unknown): value is { expense: ExpenseTombstone } => record(value) && record(value.expense) &&
    exactKeys(value.expense, 'id', 'roomId', 'revision', 'deletedAt') && value.expense.id === id &&
    value.expense.roomId === roomId && timestamp(value.expense.revision) && value.expense.revision > 0 &&
    timestamp(value.expense.deletedAt)

export const expenseRecoveryResponse = (roomId: string, id: string) =>
  (value: unknown): value is { expense: RoomExpense | ExpenseTombstone } =>
    expenseResponse(roomId, { id })(value) || expenseTombstone(roomId, id)(value)

// IDs are database-wide and never reused. Retain only immutable policy facts across this tab's financial reads.
const knownPolicies = new Map<string, AllocationPolicy>()
export function checkAndRememberPolicies(expenses: readonly RoomExpense[]) {
  if (expenses.some(({ id, allocationPolicy }) => knownPolicies.has(id) && knownPolicies.get(id) !== allocationPolicy)) return false
  for (const { id, allocationPolicy } of expenses) knownPolicies.set(id, allocationPolicy)
  return true
}

export function roomExpenses(value: unknown, roomId: string): value is RoomExpense[] {
  return Array.isArray(value) && value.length <= 150 && value.every((item) => roomExpense(item, roomId)) &&
    new Set(value.map(({ id }) => id)).size === value.length
}

function transfer(value: unknown): value is Transfer {
  return record(value) && isId(value.fromParticipantId) && isId(value.toParticipantId) &&
    value.fromParticipantId!==value.toParticipantId && timestamp(value.amount) && value.amount>0
}

export function pendingExpenses(value: unknown, roomId: string): value is RoomExpense[] {
  return roomExpenses(value, roomId) && value.every(item => item.deletedAt === null && item.settlementRoundId === null)
}

export function activeSnapshot(value: unknown, roomId: string): value is ActiveSnapshot {
  return record(value) && isRoomDetails(value.details, roomId)
    && (value.syncRevision === undefined || timestamp(value.syncRevision))
    && timestamp(value.finalizedCount) && pendingExpenses(value.expenses, roomId)
    && (value.expenseUsage === undefined || record(value.expenseUsage) &&
      timestamp(value.expenseUsage.additions) && timestamp(value.expenseUsage.edits) &&
      value.expenseUsage.additions >= value.finalizedCount + value.expenses.length)
    // Pre-beta rooms held up to 150 expenses. Today's quotas only constrain new writes.
    && value.finalizedCount + value.expenses.length <= 150 && checkAndRememberPolicies(value.expenses)
}

export function asOverview(snapshot: ActiveSnapshot): RoomOverview {
  return { ...snapshot.details, syncRevision: snapshot.syncRevision, pending: snapshot.expenses, finalizedCount: snapshot.finalizedCount, expenseUsage: snapshot.expenseUsage }
}

type ExpenseMutation<T> = {
  guest: string
  roomId: string
  body: object
  intent?: RoomIntent
  includeOverview?: boolean
  acceptsReceipt: (value: unknown) => value is { expense: T }
} & ({ method: 'POST'; operationId: string } | { method: 'PATCH' | 'DELETE'; id: string })

function expenseErrorDetails(_status: number, error: Record<string, unknown>) {
  const impact = error.code === 'departed_expense_impact' && timestamp(error.rosterVersion) &&
    typeof error.impactDigest === 'string' && /^[a-f0-9]{64}$/.test(error.impactDigest) &&
    Array.isArray(error.impact) && error.impact.length > 0 && error.impact.every((item: unknown): item is DepartedImpact =>
      record(item) && isId(item.participantId) && typeof item.displayName === 'string' && isId(item.payerBefore) &&
      (item.payerAfter === null || isId(item.payerAfter)) &&
      [item.before, item.after, item.receivingBefore, item.receivingAfter].every(timestamp) &&
      [item.beforePairs, item.afterPairs].every((list) => Array.isArray(list) && list.every(transfer)))
    ? { entries: error.impact, rosterVersion: error.rosterVersion, digest: error.impactDigest } : undefined
  return { impact }
}

export async function expenseMutation<T>(
  { roomId, acceptsReceipt, ...options }: ExpenseMutation<T>,
): Promise<{ expense: T; overview?: RoomOverview | null }> {
  const path = options.method === 'POST' ? expensesPath(roomId) : expensePath(roomId, options.id)
  const receipt = await request(path, acceptsReceipt, { ...options, errorDetails: expenseErrorDetails })
  if (!('overview' in receipt)) return { expense: receipt.expense }
  return { ...receipt, overview: activeSnapshot(receipt.overview, roomId) ? asOverview(receipt.overview) : null }
}

type ExpenseChangeOptions = {
  guest: string
  roomId: string
  id: string
  expectedRevision: number
  intent?: RoomIntent
  impactDigest?: string
  includeOverview?: boolean
}

export const readExpenses = (guest: string, roomId: string, signal?: AbortSignal) =>
  request(expensesPath(roomId), (value): value is { expenses: RoomExpense[] } =>
    record(value) && roomExpenses(value.expenses, roomId) && checkAndRememberPolicies(value.expenses), { guest, signal })

export function readExpense({ guest, roomId, expenseId, signal }: {
  guest: string; roomId: string; expenseId: string; signal?: AbortSignal
}) {
  return request(expensePath(roomId, expenseId), expenseRecoveryResponse(roomId, expenseId), { guest, signal })
}

export const editExpense = ({ guest, roomId, id, fields, expectedRevision, intent, impactDigest, includeOverview = false }:
  ExpenseChangeOptions & { fields: ExpenseFields }) =>
  expenseMutation({
    guest, roomId, id, method: 'PATCH', intent, includeOverview,
    body: { ...fields, expectedRevision, impactDigest },
    acceptsReceipt: expenseResponse(roomId, { id }),
  })

export const deleteExpense = ({ guest, roomId, id, expectedRevision, intent, impactDigest, includeOverview = false }: ExpenseChangeOptions) =>
  expenseMutation({
    guest, roomId, id, method: 'DELETE', intent, includeOverview,
    body: { expectedRevision, impactDigest },
    acceptsReceipt: expenseTombstone(roomId, id),
  })
