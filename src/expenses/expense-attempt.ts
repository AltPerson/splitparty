import { expenseDescription, maxExpenseAmount } from '../../domain/expense-input'
import { retainedRoomProfileLimit } from '../../domain/room-capacity'
import { ApiError, isAmbiguousWrite, isId } from '../transport/api'
import type { ExpenseFields, Membership, RoomIntent } from '../transport/api'

export type ExpenseAttempt = Required<RoomIntent> & {
  operationId: string
  participantId: string
  input: ExpenseFields
}
export type SaveAttempt = (attempt?: ExpenseAttempt | 'unknown' | { upgrade: string }) => void
export type PendingCreate = ExpenseAttempt | 'unknown' | 'unavailable' | undefined

export function attemptAfterFailure(failure: unknown, submission: 'create' | 'retry') {
  if (!(failure instanceof ApiError)) return 'keep'
  const { code } = failure
  if (code === 'invalid_financial_protocol' || code === 'financial_client_update_required') return 'upgrade'
  if (code === 'membership_changed') return submission === 'retry' ? 'warn' : 'clear'
  if (['room_not_found', 'session_required', 'identity_changed', 'expense_deleted',
    'expense_operation_conflict', 'room_closed', 'beta_finalized'].includes(code)) return 'clear'

  // A rejected retry cannot rule out a delayed commit of the original purchase.
  if (submission === 'retry' || isAmbiguousWrite(failure)) return 'keep'
  if (['invalid_body', 'invalid_participants', 'expense_limit_reached', 'beta_add_limit'].includes(code)) return 'clear'
  return 'keep'
}

// v4 writes and deletes its own '1' marker. Its lifecycle must never own the v5 payload.
const legacyPrefix = 'splitparty:expense-create-review:'
const prefix = 'splitparty:expense-create-v5:'
// The rollback client (5a51104) removes all retired payment markers on startup.
// A missing owner flag means v4 may have replaced our '1' with a different purchase's '1'.
// This hint controls a warning only. Never use it to authorize or retry a purchase.
const retiredPrefix = 'splitparty:payment-review:'
const ownerPrefix = retiredPrefix + 'v5:'
const ownerFor = (guest: string, room: string) => ownerPrefix + guest + ':' + room
const markerFor = (guest: string, room: string) => legacyPrefix + guest + ':' + room
const keyFor = (guest: string, room: string) => prefix + guest + ':' + room
// Survives a modal or route remount even if the browser denies storage.
type ReviewScope = Pick<Membership, 'participantId' | 'membershipVersion'>
const pending = new Map<string, { value: ExpenseAttempt | ReviewScope; upgradeRequired?: boolean }>()

function sameMembership(scope: ReviewScope, room: Membership) {
  return scope.participantId === room.participantId && scope.membershipVersion === room.membershipVersion
}

export function clearRetiredPaymentMarkers() {
  try {
    for (let index = sessionStorage.length - 1; index >= 0; index--) {
      const key = sessionStorage.key(index)
      if (key?.startsWith(retiredPrefix) && !key.startsWith(ownerPrefix)) sessionStorage.removeItem(key)
    }
  } catch { /* A previous tab's storage may be unavailable. */ }
}

function validAttempt(value: unknown): value is ExpenseAttempt {
  if (!value || typeof value !== 'object') return false
  const { operationId, participantId, membershipVersion, rosterVersion, input } = value as ExpenseAttempt
  return Object.keys(value).length === 5 && isId(operationId) && isId(participantId) &&
    Number.isSafeInteger(membershipVersion) && membershipVersion >= 0 && Number.isSafeInteger(rosterVersion) && rosterVersion >= 0 &&
    Boolean(input) && Object.keys(input).length === 4 && typeof input.description === 'string' &&
    expenseDescription(input.description) === input.description && Number.isSafeInteger(input.amount) &&
    input.amount > 0 && input.amount <= maxExpenseAmount && isId(input.payerId) &&
    Array.isArray(input.consumerIds) && input.consumerIds.length > 0 && input.consumerIds.length <= retainedRoomProfileLimit &&
    input.consumerIds.every(isId) && new Set(input.consumerIds).size === input.consumerIds.length
}

export function readAttempt(guest: string, room: Membership): PendingCreate {
  const key = keyFor(guest, room.id)
  const cached = pending.get(key)?.value
  if (cached && !('operationId' in cached)) return 'unknown'
  let raw: ReviewScope | string | null
  try { raw = cached ?? sessionStorage.getItem(key) ?? sessionStorage.getItem(markerFor(guest, room.id)) }
  catch { return 'unavailable' }
  try {
    if (raw === null) return
    const value: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw
    // A legacy '1' or damaged entry cannot be retried safely.
    if (!validAttempt(value) || !sameMembership(value, room)) return 'unknown'
    return value
  } catch { return 'unknown' }
}

// Incompatibility belongs to this tab's attempt, never to the serialized financial payload.
export function readPurchase(guest: string, room: Membership) {
  const pendingCreate = readAttempt(guest, room)
  const upgradeRequired = typeof pendingCreate === 'object' && pending.get(keyFor(guest, room.id))?.upgradeRequired === true
  return { pendingCreate, memoryOnly: isMemoryOnly(guest, room.id), upgradeRequired }
}

export function requireUpgrade(guest: string, room: Membership, operationId: string) {
  const attempt = readAttempt(guest, room)
  if (typeof attempt !== 'object' || attempt.operationId !== operationId) return
  pending.set(keyFor(guest, room.id), { value: attempt, upgradeRequired: true })
}

function isMemoryOnly(guest: string, room: string) {
  const key = keyFor(guest, room)
  const attempt = pending.get(key)?.value
  if (!attempt || !('operationId' in attempt)) return false
  try { return sessionStorage.getItem(key) !== JSON.stringify(attempt) }
  catch { return true }
}

export function rememberAttempt(guest: string, room: string, attempt: ExpenseAttempt) {
  const key = keyFor(guest, room)
  pending.set(key, { value: attempt })
  try { sessionStorage.setItem(markerFor(guest, room), '1') } catch { /* Best-effort warning on rollback. */ }
  try {
    sessionStorage.setItem(key, JSON.stringify(attempt))
  } catch { return false }
  try { sessionStorage.setItem(ownerFor(guest, room), '1') } catch { /* Keep the payload even if this hint fails. */ }
  return true
}

export function needsLegacyReview(guest: string, room: string) {
  // A memory-only attempt has no persistent owner flag.
  if (isMemoryOnly(guest, room)) return false
  try {
    return sessionStorage.getItem(markerFor(guest, room)) === '1' &&
      sessionStorage.getItem(ownerFor(guest, room)) !== '1'
  } catch { return true }
}

export function markUnknownAttempt(guest: string, room: Membership) {
  const key = keyFor(guest, room.id)
  const cached = pending.get(key)?.value
  if (cached && !('operationId' in cached) && sameMembership(cached, room)) return
  // Keep only the scope for confirmed leave cleanup, never the obsolete input or UUID.
  pending.set(key, { value: { participantId: room.participantId, membershipVersion: room.membershipVersion } })
  try { sessionStorage.removeItem(key) } catch { /* Memory takes precedence. */ }
  try { sessionStorage.removeItem(ownerFor(guest, room.id)) } catch { /* Storage unavailable. */ }
  try { sessionStorage.setItem(markerFor(guest, room.id), '1') } catch { /* Keep the warning in memory. */ }
}

export function clearAttempt(guest: string, room: string) {
  pending.delete(keyFor(guest, room))
  for (const key of [keyFor(guest, room), markerFor(guest, room), ownerFor(guest, room)]) {
    try { sessionStorage.removeItem(key) } catch { /* Storage unavailable. */ }
  }
}

export function clearMembershipAttempt(guest: string, room: Membership) {
  const scope = pending.get(keyFor(guest, room.id))?.value ?? readAttempt(guest, room)
  if (typeof scope === 'object' && sameMembership(scope, room)) clearAttempt(guest, room.id)
}

export function clearOtherAttempts(guest: string | null) {
  const stale = (key: string) => [prefix, legacyPrefix, ownerPrefix].some(start =>
    key.startsWith(start) && (!guest || !key.startsWith(start + guest + ':')))
  for (const key of pending.keys()) if (stale(key)) pending.delete(key)
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i)
      if (key && stale(key)) sessionStorage.removeItem(key)
    }
  } catch { /* Never use an old guest's entry for another guest. */ }
}
