import { readExpense } from '../expenses/api/expenses'
import { readCalculation } from '../expenses/api/calculations'
import { readRoomHistory, readRoomOverview } from '../rooms/api/room-overview'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { focusManager, onlineManager, QueryClient, QueryObserver } from '@tanstack/react-query'
import { ApiError, request, roomReadRetryAt } from './api'
import { personalFinanceKey, roomKey } from '../identity/guest-session'
import { listenForQueryFocus } from '../identity/query-focus'

let scopeNumber = 0
function scope() {
  const suffix = String(++scopeNumber).padStart(12, '0')
  return { guest: '10000000-0000-4000-8000-' + suffix, room: '20000000-0000-4000-8000-' + suffix }
}
const path = (room: string, suffix = ''): `/api/${string}` => `/api/rooms/${room}${suffix}`
const accepts = (value: unknown): value is { ok: true } =>
  typeof value === 'object' && value !== null && 'ok' in value && value.ok === true
const success = () => Response.json({ ok: true }, { headers: { 'X-SplitParty-Finance': 'expense-allocation-v4' } })
const limited = (after?: string) => Response.json({ error: { code: 'read_limited' } }, {
  status: 429, headers: after === undefined ? undefined : { 'Retry-After': after },
})
const cleanups: (() => void)[] = []

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-09T12:00:00Z'))
})
afterEach(() => {
  cleanups.splice(0).forEach(cleanup => cleanup())
  focusManager.setEventListener(() => undefined)
  focusManager.setFocused(undefined)
  onlineManager.setOnline(true)
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('scoped room read limits', () => {
  it('shares a server hold across overview, personal, history and detail reads without another HTTP request', async () => {
    const { guest, room } = scope()
    const fetch = vi.fn<typeof globalThis.fetch>(async () => success()).mockResolvedValueOnce(limited('10'))
    vi.stubGlobal('fetch', fetch)
    const failure = await readRoomOverview({ guest, roomId: room }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ApiError)
    expect(roomReadRetryAt(guest, room)).toBe(Date.now() + 10_000)
    const signal = new AbortController().signal
    for (const read of [
      () => readRoomOverview({ guest, roomId: room }),
      () => readCalculation({ guest, room }),
      () => readRoomHistory({ guest, roomId: room, signal }),
      () => readExpense({ guest, roomId: room, expenseId: room, signal }),
      () => request(path(room, '?include=finalizedCount'), accepts, { guest }),
    ]) await expect(read()).rejects.toBe(failure)
    await vi.advanceTimersByTimeAsync(9999)
    await expect(request(path(room), accepts, { guest })).rejects.toBe(failure)
    expect(fetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(request(path(room), accepts, { guest })).resolves.toEqual({ ok: true })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(roomReadRetryAt(guest, room)).toBeUndefined()
  })

  it('isolates guest and room scopes and leaves unrelated GET routes available', async () => {
    const first = scope()
    const second = scope()
    const fetch = vi.fn<typeof globalThis.fetch>(async () => success()).mockResolvedValueOnce(limited('20'))
    vi.stubGlobal('fetch', fetch)
    await expect(request(path(first.room), accepts, { guest: first.guest })).rejects.toMatchObject({ status: 429 })
    for (const [url, guest] of [
      [path(first.room), second.guest], [path(second.room), first.guest],
      ['/api/session', first.guest], ['/api/rooms/availability', first.guest],
      ['/api/rooms/allowance', first.guest],
    ] as const) await expect(request(url, accepts, { guest })).resolves.toEqual({ ok: true })
    expect(fetch).toHaveBeenCalledTimes(6)
    expect(roomReadRetryAt(second.guest, first.room)).toBeUndefined()
    expect(roomReadRetryAt(first.guest, second.room)).toBeUndefined()
    await expect(request(path(first.room), accepts, { guest: first.guest })).rejects.toMatchObject({ status: 429 })
    expect(fetch).toHaveBeenCalledTimes(6)
  })

  it('does not let a late shorter 429 or an earlier successful response shorten the newest hold', async () => {
    const { guest, room } = scope()
    let finishSuccess!: (value: Response) => void
    let finishShorter!: (value: Response) => void
    let finishLater!: (value: Response) => void
    const fetch = vi.fn<typeof globalThis.fetch>(async () => success())
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finishSuccess = resolve }))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finishShorter = resolve }))
      .mockImplementationOnce(() => new Promise<Response>(resolve => { finishLater = resolve }))
    vi.stubGlobal('fetch', fetch)
    const earlier = request(path(room), accepts, { guest })
    const shorter = request(path(room, '/calculations'), accepts, { guest }).catch((error: unknown) => error)
    const later = request(path(room, '/expenses?include=active'), accepts, { guest }).catch((error: unknown) => error)
    finishLater(limited('20'))
    expect(await later).toBeInstanceOf(ApiError)
    const deadline = roomReadRetryAt(guest, room)
    expect(deadline).toBe(Date.now() + 20_000)
    finishShorter(limited('5'))
    expect(await shorter).toBeInstanceOf(ApiError)
    finishSuccess(success())
    await expect(earlier).resolves.toEqual({ ok: true })
    expect(roomReadRetryAt(guest, room)).toBe(deadline)
    await vi.advanceTimersByTimeAsync(10_000)
    await expect(request(path(room), accepts, { guest })).rejects.toMatchObject({ status: 429, retryAt: deadline })
    expect(fetch).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(10_000)
    await expect(request(path(room), accepts, { guest })).resolves.toEqual({ ok: true })
    expect(fetch).toHaveBeenCalledTimes(4)
  })

  it.each([undefined, 'not-a-deadline'])('uses a bounded fallback for a missing or invalid Retry-After (%s)', async after => {
    const { guest, room } = scope()
    const fetch = vi.fn<typeof globalThis.fetch>(async () => success()).mockResolvedValueOnce(limited(after))
    vi.stubGlobal('fetch', fetch)
    await expect(request(path(room), accepts, { guest })).rejects.toMatchObject({ status: 429, retryAt: Date.now() + 60_000 })
    await vi.advanceTimersByTimeAsync(59_999)
    await expect(request(path(room), accepts, { guest })).rejects.toMatchObject({ status: 429 })
    expect(fetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await expect(request(path(room), accepts, { guest })).resolves.toEqual({ ok: true })
  })

  it('consumes a blocked explicit read without queuing its activity and never retries a mutation', async () => {
    const { guest, room } = scope()
    const fetch = vi.fn<typeof globalThis.fetch>(async () => success()).mockResolvedValueOnce(limited('10'))
    vi.stubGlobal('fetch', fetch)
    await expect(request(path(room), accepts, { guest })).rejects.toMatchObject({ status: 429 })
    await expect(request(path(room), accepts, { guest, activity: true })).rejects.toMatchObject({ status: 429 })
    expect(fetch).toHaveBeenCalledTimes(1)
    await expect(request(path(room, '/rename'), accepts, { guest, method: 'POST', body: { name: 'Changed' } }))
      .resolves.toEqual({ ok: true })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch.mock.calls[1][1]).toMatchObject({ method: 'POST' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(fetch).toHaveBeenCalledTimes(2)
    await expect(request(path(room), accepts, { guest })).resolves.toEqual({ ok: true })
    expect(fetch.mock.calls[2][1]?.headers).not.toHaveProperty('X-Session-Activity')
    expect(fetch.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1)
  })

  it('allows a terminal authorization response after the hold expires', async () => {
    const { guest, room } = scope()
    const fetch = vi.fn<typeof globalThis.fetch>(async () => success()).mockResolvedValueOnce(limited('1'))
      .mockResolvedValueOnce(Response.json({ error: { code: 'room_access_required' } }, { status: 403 }))
    vi.stubGlobal('fetch', fetch)
    await expect(request(path(room), accepts, { guest })).rejects.toMatchObject({ status: 429 })
    await vi.advanceTimersByTimeAsync(1000)
    await expect(request(path(room), accepts, { guest })).rejects.toMatchObject({ status: 403, code: 'room_access_required' })
    expect(roomReadRetryAt(guest, room)).toBeUndefined()
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})

class Page extends EventTarget {
  visibilityState: DocumentVisibilityState = 'visible'
}

describe('room query wake during a server hold', () => {
  it.each(['overview', 'personal'] as const)('suppresses native focus and reconnect for %s, including after a cache patch', async view => {
    const { guest, room } = scope()
    const fetch = vi.fn<typeof globalThis.fetch>(async () => success()).mockResolvedValueOnce(limited('10'))
    vi.stubGlobal('fetch', fetch)
    await expect(request(path(room), accepts, { guest })).rejects.toMatchObject({ status: 429 })
    const page = new Page()
    const browser = new EventTarget()
    vi.stubGlobal('document', page)
    focusManager.setFocused(undefined)
    focusManager.setEventListener(notify => listenForQueryFocus(notify, page, browser))
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    cache.mount()
    const queryKey = view === 'overview' ? roomKey(guest, room) : personalFinanceKey(guest, room)
    const queryFn = vi.fn(() => request(path(room, view === 'personal' ? '/calculations' : ''), accepts, { guest }))
    cache.setQueryData(queryKey, { ok: true })
    const observer = new QueryObserver(cache, { queryKey, queryFn, refetchOnMount: false,
      refetchOnWindowFocus: () => roomReadRetryAt(guest, room) === undefined,
      refetchOnReconnect: () => roomReadRetryAt(guest, room) === undefined,
    })
    const stop = observer.subscribe(() => {})
    cleanups.push(() => { stop(); cache.unmount(); cache.clear() })
    browser.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(0)
    onlineManager.setOnline(false)
    onlineManager.setOnline(true)
    await vi.advanceTimersByTimeAsync(0)
    cache.setQueryData(queryKey, { ok: true })
    browser.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(9999)
    expect(queryFn).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    browser.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(0)
    expect(queryFn).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch.mock.calls[1][1]?.headers).not.toHaveProperty('X-Session-Activity')
  })
})
