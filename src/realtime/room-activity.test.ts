import { describe, expect, it } from 'vitest'
import type { RoomDetails, RoomExpense, RoomOverview } from '../transport/api'
import { enqueue, notificationMessage } from '../notifications/notification-events'
import type { Notice, NotificationEvent } from '../notifications/notification-events'
import { roomActivity } from './room-activity'

const person = (id: string, claimed = true, membershipState: RoomDetails['participants'][number]['membershipState'] = 'active') =>
  ({ id, displayName: id, claimed, membershipState })
const expense = (id: string, createdByParticipantId = 'peer', revision = 1): RoomExpense =>
  ({ id, roomId: 'room', createdByParticipantId, revision, payerId: createdByParticipantId,
    consumerIds: ['viewer'], description: id, amount: 1000, allocationPolicy: 'payer_remainder_v1', createdAt: 1,
    updatedAt: 1, deletedAt: null, settlementRoundId: null })
const snapshot = (syncRevision: number, overrides?: Partial<RoomOverview>): RoomOverview => ({
  syncRevision, room: { id: 'room', name: 'Room', createdAt: 1, closedAt: null,
    participantId: 'viewer', membershipVersion: 1, isOrganizer: false },
  participants: [person('viewer'), person('peer')], pending: [], finalizedCount: 0, ...overrides,
})
const roster = (...people: RoomDetails['participants']) => [person('viewer'), ...people]

describe('verified room activity', () => {
  it('distinguishes expense additions, revisions and removals without naming the actor', () => {
    const pending = snapshot(2, { pending: [expense('trip')] })
    expect(roomActivity(snapshot(1), pending, 2)).toEqual({ event: 'roomActivityExpenseAdded' })
    expect(roomActivity(pending, snapshot(3, { pending: [expense('trip', 'peer', 2)] }), 3))
      .toEqual({ event: 'roomActivityExpenseEdited' })
    expect(roomActivity(pending, snapshot(3), 3)).toEqual({ event: 'roomActivityExpenseDeleted' })
    expect(roomActivity(snapshot(1), snapshot(2, { pending: [expense('mine', 'viewer')] }), 2)).toBeUndefined()
  })

  it.each([
    [undefined, person('peer', false), 'roomActivityFreeProfile'],
    [undefined, person('peer'), 'roomActivityJoined'],
    [person('peer', false), person('peer'), 'roomActivityClaimed'],
    [person('peer'), person('peer', true, 'left'), 'roomActivityLeft'],
    [person('peer'), person('peer', true, 'kicked'), 'roomActivityRemoved'],
    [person('peer', true, 'kicked'), person('peer'), 'roomActivityReturned'],
  ] as const)('classifies supported participant transitions %#', (previous, next, event) => {
    expect(roomActivity(snapshot(1, { participants: roster(...(previous ? [previous] : [])) }),
      snapshot(2, { participants: roster(next) }), 2)).toEqual({ event, person: 'peer' })
  })

  it('omits unavailable or mismatched snapshots and suppresses local profile additions', () => {
    const before = snapshot(3)
    const after = snapshot(4, { participants: roster(person('peer'), person('free', false)) })
    expect(roomActivity(before, after, 3)).toBeUndefined()
    expect(roomActivity(before, after, 4, change => change[0] === 'add' && change[1] === 'free')).toBeUndefined()
    expect(roomActivity(before, { ...after, room: { ...after.room, closedAt: 1 } }, 4)).toBeUndefined()
    expect(roomActivity(before, { ...after, room: { ...after.room, membershipVersion: 2 } }, 4)).toBeUndefined()
    expect(roomActivity(before, { ...after, room: { ...after.room, participantId: 'peer' } }, 4)).toBeUndefined()
  })

  it('recognizes finalization and collapses burst changes', () => {
    const before = snapshot(1, { pending: [expense('trip')] })
    expect(roomActivity(before, snapshot(2, { finalizedCount: 1 }), 2)).toEqual({ event: 'roomActivitySettled' })
    expect(roomActivity(before, snapshot(3, { pending: [expense('meal'), expense('tea')] }), 3))
      .toEqual({ event: 'roomActivityUpdated' })
  })
})

it('keeps one remote notice in the waiting queue and preserves local feedback', () => {
  const notice = (event: NotificationEvent): Notice => ({ event, valid: () => true, queuedAt: 0 })
  const local = notice('expenseSaved')
  const first = notice('roomActivityJoined')
  const second = notice('roomActivityExpenseAdded')
  const waiting = enqueue(enqueue([local], first), second)
  expect(waiting.map(item => item.event)).toEqual(['expenseSaved', 'roomActivityUpdated'])
  expect(enqueue(waiting, notice('expenseDeleted')).map(item => item.event)).toEqual(['expenseSaved', 'expenseDeleted'])
  expect(notificationMessage('roomActivityJoined', 'en', '$&')).toContain('$&')
})

it('distinguishes renames and removals of free profiles by stable ID', () => {
  const free = person('free', false)
  const before = snapshot(1, { participants: roster(free, person('peer')) })
  const renamed = snapshot(2, { participants: roster({ ...free, displayName: 'Олена' }, person('peer')) })
  const removed = snapshot(2, { participants: roster(person('peer')) })
  expect(roomActivity(before, renamed, 2)).toEqual({ event: 'roomActivityFreeProfileRenamed', person: 'Олена', previousPerson: 'free' })
  expect(roomActivity(before, removed, 2)).toEqual({ event: 'roomActivityFreeProfileRemoved', person: 'free' })
  expect(roomActivity(before, renamed, 2, ([action, id, name]) => action === 'rename' && id === 'free' && name === 'Олена')).toBeUndefined()
  expect(roomActivity(before, removed, 2, ([action, id]) => action === 'remove' && id === 'free')).toBeUndefined()
  expect(roomActivity(before, { ...renamed, syncRevision: 3 }, 3)).toEqual({ event: 'roomActivityUpdated' })
  expect(roomActivity(snapshot(1, { participants: roster(person('peer')) }), snapshot(2, { participants: roster() }), 2)).toBeUndefined()
  expect(roomActivity(before, snapshot(2, { participants: roster({ ...person('peer'), displayName: 'Changed' }, free) }), 2)).toBeUndefined()
  expect(notificationMessage('roomActivityFreeProfileRenamed', 'en', 'New {previousPerson}', 'Old {person}'))
    .toBe('Free profile “\u2068Old {person}\u2069” was renamed to “\u2068New {previousPerson}\u2069”.')
})
