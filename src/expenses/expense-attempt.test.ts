import { afterEach, expect, it, vi } from 'vitest'
import { ApiError } from '../transport/api'
import {
  attemptAfterFailure, clearAttempt, clearMembershipAttempt, clearOtherAttempts, clearRetiredPaymentMarkers,
  markUnknownAttempt, needsLegacyReview, readAttempt, rememberAttempt,
} from './expense-attempt'

const participantId = '56c780fb-7d23-4b7f-8983-cd4f011da698'
const operationId = 'c3bb0848-fa31-4f67-abc4-40aac333c3f7'
const room = { id: 'room', name: 'Dinner', createdAt: 1, closedAt: null, participantId,
  membershipVersion: 2, rosterVersion: 4, isOrganizer: false }
const attempt = { participantId, operationId, membershipVersion: 2, rosterVersion: 4,
  input: { description: 'Soup', amount: 1200, payerId: participantId, consumerIds: [participantId] } }

afterEach(() => {
  clearOtherAttempts(null)
  vi.unstubAllGlobals()
})

it.each([
  ['invalid_body', 400],
  ['invalid_participants', 400],
  ['expense_limit_reached', 409],
  ['beta_add_limit', 409],
] as const)('only a first refusal can discard the purchase on %s', (code, status) => {
  const failure = new ApiError(status, code)
  expect(attemptAfterFailure(failure, 'create')).toBe('clear')
  expect(attemptAfterFailure(failure, 'retry')).toBe('keep')
})

it('keeps just a warning if the roster changed after a possible commit', () => {
  const failure = new ApiError(409, 'membership_changed')
  expect(attemptAfterFailure(failure, 'create')).toBe('clear')
  expect(attemptAfterFailure(failure, 'retry')).toBe('warn')
})

it.each(['create', 'retry'] as const)('protects uncertain purchases and discards invalid operations on %s', send => {
  expect(attemptAfterFailure(new ApiError(503, 'invalid_participants'), send)).toBe('keep')
  expect(attemptAfterFailure(new ApiError(0, 'network_failure'), send)).toBe('keep')
  expect(attemptAfterFailure(new Error('lost receipt'), send)).toBe('keep')
  expect(attemptAfterFailure(new ApiError(200, 'invalid_financial_protocol'), send)).toBe('upgrade')
  expect(attemptAfterFailure(new ApiError(409, 'financial_client_update_required'), send)).toBe('upgrade')
  expect(attemptAfterFailure(new ApiError(409, 'expense_operation_conflict'), send)).toBe('clear')
  expect(attemptAfterFailure(new ApiError(409, 'expense_deleted'), send)).toBe('clear')
})

it('scopes leave cleanup to the guest, room, participant and membership generation even without storage', () => {
  vi.stubGlobal('sessionStorage', undefined)
  expect(rememberAttempt('actor', room.id, attempt)).toBe(false)
  clearMembershipAttempt('other', room)
  clearMembershipAttempt('actor', { ...room, id: 'other' })
  clearMembershipAttempt('actor', { ...room, participantId: operationId })
  clearMembershipAttempt('actor', { ...room, membershipVersion: 1 })
  expect(readAttempt('actor', room)).toEqual(attempt)
  clearMembershipAttempt('actor', { ...room, rosterVersion: 5 })
  expect(readAttempt('actor', room)).toBe('unavailable')
})

function installStorage() {
  const entries = new Map([['other', 'keep']])
  vi.stubGlobal('sessionStorage', {
    get length() { return entries.size },
    key: (i: number) => [...entries.keys()][i],
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  })
  return entries
}

it('restores the original roster intent from storage only for the same membership', () => {
  const entries = installStorage()
  entries.set('splitparty:expense-create-v5:actor:room', JSON.stringify(attempt))
  expect(readAttempt('actor', { ...room, rosterVersion: 5 })).toEqual(attempt)
  expect(readAttempt('actor', { ...room, participantId: operationId })).toBe('unknown')
  expect(readAttempt('actor', { ...room, membershipVersion: 3 })).toBe('unknown')
})

it('keeps a scoped warning without a retryable payload when every tab write fails', () => {
  const entries = installStorage()
  vi.spyOn(sessionStorage, 'setItem').mockImplementation(() => { throw new Error('quota') })
  expect(rememberAttempt('actor', room.id, attempt)).toBe(false)
  markUnknownAttempt('actor', room)
  expect([...entries]).toEqual([['other', 'keep']])
  expect(readAttempt('actor', room)).toBe('unknown')
  expect(readAttempt('other', room)).toBeUndefined()
  clearMembershipAttempt('actor', { ...room, membershipVersion: 1 })
  expect(readAttempt('actor', room)).toBe('unknown')
  clearMembershipAttempt('actor', room)
  expect(readAttempt('actor', room)).toBeUndefined()
  markUnknownAttempt('actor', room)
  clearAttempt('actor', room.id)
  expect(readAttempt('actor', room)).toBeUndefined()
})

it('keeps a v4 warning if an old client might have replaced the compatibility marker', () => {
  const entries = installStorage()
  rememberAttempt('actor', room.id, attempt)
  entries.set('splitparty:payment-review:old', '1')
  entries.set('splitparty:payment-review:older', '1')
  clearRetiredPaymentMarkers()
  expect(entries.has('splitparty:payment-review:older')).toBe(false)
  expect(entries.get('other')).toBe('keep')
  expect(entries.has('splitparty:payment-review:old')).toBe(false)
  expect(needsLegacyReview('actor',room.id)).toBe(false)
  // v4 swept the old namespace and wrote the same literal for another purchase.
  for (const key of entries.keys()) if (key.startsWith('splitparty:payment-review:')) entries.delete(key)
  expect(needsLegacyReview('actor',room.id)).toBe(true)
  vi.spyOn(sessionStorage, 'setItem').mockImplementation(() => { throw new Error('quota') })
  markUnknownAttempt('actor', room)
  expect(entries.get('splitparty:expense-create-review:actor:room')).toBe('1')
  expect(readAttempt('actor', room)).toBe('unknown')
})

it('drops both storage generations on identity change and preserves unrelated tab data', () => {
  const entries = installStorage()
  for (const guest of ['actor', 'actor2']) rememberAttempt(guest, room.id, attempt)
  clearOtherAttempts('actor')
  expect(readAttempt('actor2', room)).toBeUndefined()
  expect(readAttempt('actor', room)).toEqual(attempt)
  expect(entries.size).toBe(4)
  clearOtherAttempts(null)
  expect(readAttempt('actor', room)).toBeUndefined()
  expect([...entries]).toEqual([['other', 'keep']])
})
