import { expenseDescription, maxExpenseAmount } from '../domain/expense-input'
import { retainedRoomProfileLimit } from '../domain/room-capacity'
import { isId } from './api'
import type { ExpenseFields, Membership, RoomIntent } from './api'

export type ExpenseAttempt = Required<RoomIntent> & {
  operationId: string
  participantId: string
  input: ExpenseFields
}
export type PendingCreate = ExpenseAttempt | 'unknown' | 'unavailable' | undefined

// v4 writes and deletes its own '1' marker. Its lifecycle must never own the v5 payload.
const legacyPrefix = 'splitparty:expense-create-review:'
const prefix = 'splitparty:expense-create-v5:'
const markerFor = (guest: string, room: string) => legacyPrefix + guest + ':' + room
const keyFor = (guest: string, room: string) => prefix + guest + ':' + room
// Survives a modal or route remount even if the browser denies storage.
const pending = new Map<string, ExpenseAttempt>()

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
  let raw: ExpenseAttempt | string | null
  try { raw = pending.get(key) ?? sessionStorage.getItem(key) ?? sessionStorage.getItem(markerFor(guest, room.id)) }
  catch { return 'unavailable' }
  try {
    if (raw === null) return
    const value: unknown = typeof raw === 'string' ? JSON.parse(raw) : raw
    // A legacy '1' or damaged entry cannot be retried safely.
    if (!validAttempt(value) || value.participantId !== room.participantId ||
      value.membershipVersion !== room.membershipVersion) return 'unknown'
    return value
  } catch { return 'unknown' }
}

export function isMemoryOnly(guest: string, room: string) {
  const key = keyFor(guest, room)
  const attempt = pending.get(key)
  if (!attempt) return false
  try { return sessionStorage.getItem(key) !== JSON.stringify(attempt) }
  catch { return true }
}

export function rememberAttempt(guest: string, room: string, attempt: ExpenseAttempt) {
  const key = keyFor(guest, room)
  pending.set(key, attempt)
  try { sessionStorage.setItem(markerFor(guest, room), '1') } catch { /* Best-effort warning on rollback. */ }
  try {
    sessionStorage.setItem(key, JSON.stringify(attempt))
    return true
  } catch { return false }
}

export function markUnknownAttempt(guest: string, room: string) {
  clearAttempt(guest, room)
  try { sessionStorage.setItem(markerFor(guest, room), '1') } catch { /* No usable tab storage. */ }
}

export function clearAttempt(guest: string, room: string) {
  pending.delete(keyFor(guest, room))
  for (const key of [keyFor(guest, room), markerFor(guest, room)]) {
    try { sessionStorage.removeItem(key) } catch { /* Storage unavailable. */ }
  }
}

export function clearMembershipAttempt(guest: string, room: Membership) {
  // Only a matching participant and membership generation yield a retryable attempt.
  if (typeof readAttempt(guest, room) === 'object') clearAttempt(guest, room.id)
}

export function clearOtherAttempts(guest: string | null) {
  const stale = (key: string) => [prefix, legacyPrefix].some(start =>
    key.startsWith(start) && (!guest || !key.startsWith(start + guest + ':')))
  for (const key of pending.keys()) if (stale(key)) pending.delete(key)
  try {
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i)
      if (key && stale(key)) sessionStorage.removeItem(key)
    }
  } catch { /* Never use an old guest's entry for another guest. */ }
}
