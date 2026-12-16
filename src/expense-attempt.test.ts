import { afterEach, expect, it, vi } from 'vitest'
import { clearMembershipAttempt, clearOtherAttempts, readAttempt, rememberAttempt } from './expense-attempt'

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

it('drops both storage generations on identity change and preserves unrelated tab data', () => {
  const entries = new Map([['other', 'keep']])
  vi.stubGlobal('sessionStorage', {
    get length() { return entries.size },
    key: (i: number) => [...entries.keys()][i],
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  })
  for (const guest of ['actor', 'actor2']) rememberAttempt(guest, room.id, attempt)
  clearOtherAttempts('actor')
  expect(readAttempt('actor2', room)).toBeUndefined()
  expect(readAttempt('actor', room)).toEqual(attempt)
  expect(entries.size).toBe(3)
  clearOtherAttempts(null)
  expect(readAttempt('actor', room)).toBeUndefined()
  expect([...entries]).toEqual([['other', 'keep']])
})
