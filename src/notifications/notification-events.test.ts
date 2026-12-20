import { describe, expect, it } from 'vitest'
import { advance, duration, enqueue } from './notification-events'
import type { Notice, NotificationEvent } from './notification-events'

const notice = (event: NotificationEvent, queuedAt = 0, valid = () => true): Notice => ({ event, queuedAt, valid })

describe('notification delivery', () => {
  it('keeps the three newest visual events regardless of tone', () => {
    const first = notice('roundReadFailed')
    const second = notice('expenseSaved')
    const third = notice('sourceEnded')
    const fourth = notice('expenseSaveReadFailed')
    expect(enqueue([first, second, third], fourth)).toEqual([second, third, fourth])
  })

  it('drops stale scope and old transient feedback before promotion', () => {
    const invalid = notice('roundReadFailed', 100, () => false)
    const old = notice('sourceConnected', 100)
    const fresh = notice('sourceConnected', 5000)
    const oldWarning = notice('expenseSaveReadFailed', 100)
    const oldError = notice('routeProblem', 100)
    expect(advance([invalid, old, oldWarning, oldError, fresh], invalid, 10_101)).toEqual({ active: fresh, waiting: [] })
  })

  it('keeps distinct financial actions and has the approved timing', () => {
    const first = notice('expenseSaved', 1)
    const second = notice('expenseSaved', 2)
    expect(enqueue([first], second)).toEqual([first, second])
    expect(duration('expenseSaved')).toBe(1500)
    expect(duration('sourceConnected')).toBe(2000)
    expect(duration('roundReadFailed')).toBe(2000)
    expect(duration('sourceEnded')).toBe(2000)
  })
})
