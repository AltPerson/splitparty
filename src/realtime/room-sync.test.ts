import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { QueryClient, QueryObserver } from '@tanstack/react-query'
import { ApiError } from '../transport/api'
import { roomKey, personalFinanceKey, settlementRoundsKey } from '../identity/guest-session'
import { createRoomSync } from './room-sync'
import type { RoomSocket, RoomSyncStatus } from './room-sync'
import { refreshRoomViews } from './use-room-sync'

class Socket extends EventTarget {
  close = vi.fn()
  message(value: unknown) { this.dispatchEvent(new MessageEvent('message', { data: typeof value === 'string' ? value : JSON.stringify(value) })) }
  fail() { this.dispatchEvent(new Event('error')) }
}

const controllers: ReturnType<typeof createRoomSync>[] = []
function fixture(read = vi.fn(async () => {}), retryAt?: () => number | undefined) {
  let active = true
  let online = true
  const sockets: Socket[] = []
  const statuses: RoomSyncStatus[] = []
  const connect = vi.fn(() => {
    const socket = new Socket()
    sockets.push(socket)
    return socket as unknown as RoomSocket
  })
  const controller = createRoomSync({ connect, read, active: () => active, online: () => online,
    status: status => statuses.push(status), random: () => 0.5, retryAt })
  controllers.push(controller)
  return { controller, sockets, read, connect, statuses,
    active: (value: boolean) => { active = value; controller.wake() },
    online: (value: boolean) => { online = value; controller.wake() },
  }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => { controllers.splice(0).forEach(controller => controller.stop()); vi.useRealTimers() })

describe('room live connection', () => {
  it('resyncs after ready, coalesces changes and ignores duplicate/older revisions', async () => {
    const f = fixture()
    f.sockets[0].message({ type: 'ready', revision: 2 })
    await vi.advanceTimersByTimeAsync(250)
    expect(f.read).toHaveBeenCalledTimes(1)
    expect(f.statuses.at(-1)).toBe('live')
    for (const revision of [3, 4, 4, 2]) f.sockets[0].message({ type: 'changed', revision })
    await vi.advanceTimersByTimeAsync(250)
    expect(f.read).toHaveBeenCalledTimes(2)
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(60_000)
      f.sockets[0].message('pong')
    }
    expect(f.read).toHaveBeenCalledTimes(2)
    expect(f.connect).toHaveBeenCalledTimes(1)
  })

  it('performs one trailing read when changes arrive during a snapshot', async () => {
    let finish!: () => void
    const read = vi.fn(async () => {})
      .mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    const f = fixture(read)
    f.sockets[0].message({ type: 'ready', revision: 1 })
    await vi.advanceTimersByTimeAsync(250)
    f.sockets[0].message({ type: 'changed', revision: 2 })
    f.sockets[0].message({ type: 'changed', revision: 3 })
    await vi.advanceTimersByTimeAsync(1000)
    expect(read).toHaveBeenCalledTimes(1)
    finish()
    await vi.advanceTimersByTimeAsync(250)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('recovers a failed last read without requiring another event', async () => {
    const read = vi.fn(async () => {}).mockRejectedValueOnce(new ApiError(503, 'read_failed'))
    const f = fixture(read)
    f.sockets[0].message({ type: 'ready', revision: 1 })
    await vi.advanceTimersByTimeAsync(250)
    expect(f.statuses.at(-1)).toBe('retrying')
    await vi.advanceTimersByTimeAsync(1000)
    expect(read).toHaveBeenCalledTimes(2)
    expect(f.statuses.at(-1)).toBe('live')
  })

  it('bounds failed reads and respects server retry timing', async () => {
    const failure = new ApiError(429, 'limited', Date.now() + 10_000)
    const f = fixture(vi.fn(async () => { throw failure }))
    f.sockets[0].message({ type: 'ready', revision: 1 })
    await vi.advanceTimersByTimeAsync(9000)
    expect(f.read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(f.read).toHaveBeenCalledTimes(3)
    expect(f.statuses.at(-1)).toBe('paused')
  })

  it.each(['offline', 'hidden', 'manual'] as const)('preserves Retry-After across %s recovery and incoming changes', async recovery => {
    const deadline = Date.now() + 10_000
    const read = vi.fn(async () => {}).mockRejectedValueOnce(new ApiError(429, 'limited', deadline))
    const f = fixture(read)
    f.sockets[0].message({ type: 'ready', revision: 1 })
    await vi.advanceTimersByTimeAsync(250)
    expect(read).toHaveBeenCalledTimes(1)
    if (recovery === 'offline') { f.online(false); f.online(true) }
    else if (recovery === 'hidden') { f.active(false); f.active(true) }
    else f.controller.retry()
    f.sockets.at(-1)?.message({ type: 'ready', revision: 1 })
    for (const revision of [2, 3, 4]) f.sockets.at(-1)?.message({ type: 'changed', revision })
    await vi.advanceTimersByTimeAsync(9749)
    expect(read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(251)
    expect(read).toHaveBeenCalledTimes(2)
    expect(f.statuses.at(-1)).toBe('live')
  })

  it('rechecks a shared deadline before an already queued read and follows later extensions', async () => {
    let deadline: number | undefined
    const f = fixture(vi.fn(async () => {}), () => deadline)
    f.sockets[0].message({ type: 'ready', revision: 1 })
    await vi.advanceTimersByTimeAsync(250)
    f.sockets[0].message({ type: 'changed', revision: 2 })
    deadline = Date.now() + 5000
    await vi.advanceTimersByTimeAsync(250)
    expect(f.read).toHaveBeenCalledTimes(1)
    deadline += 5000
    await vi.advanceTimersByTimeAsync(9749)
    expect(f.read).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(251)
    expect(f.read).toHaveBeenCalledTimes(2)
    f.controller.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('retains a later 429 deadline through another reconnect', async () => {
    const firstDeadline = Date.now() + 10_000
    const read = vi.fn(async () => {})
      .mockRejectedValueOnce(new ApiError(429, 'limited', firstDeadline))
      .mockImplementationOnce(async () => { throw new ApiError(429, 'limited_again', Date.now() + 20_000) })
    const f = fixture(read)
    f.sockets[0].message({ type: 'ready', revision: 1 })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(read).toHaveBeenCalledTimes(2)
    f.online(false)
    f.online(true)
    f.sockets[1].message({ type: 'ready', revision: 2 })
    await vi.advanceTimersByTimeAsync(19_999)
    expect(read).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(251)
    expect(read).toHaveBeenCalledTimes(3)
    expect(f.statuses.at(-1)).toBe('live')
  })

  it('keeps terminal access closed during a server hold and checks access when eligible', async () => {
    const read = vi.fn(async () => {})
      .mockRejectedValueOnce(new ApiError(429, 'limited', Date.now() + 10_000))
      .mockRejectedValueOnce(new ApiError(403, 'room_access_required'))
    const f = fixture(read)
    f.sockets[0].message({ type: 'ready', revision: 1 })
    await vi.advanceTimersByTimeAsync(250)
    f.sockets[0].message({ type: 'unavailable', reason: 'access' })
    expect(f.sockets[0].close).toHaveBeenCalled()
    expect(f.statuses.at(-1)).toBe('paused')
    f.active(false)
    f.active(true)
    await vi.advanceTimersByTimeAsync(9749)
    expect(read).toHaveBeenCalledTimes(1)
    expect(f.connect).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(251)
    expect(read).toHaveBeenCalledTimes(2)
    expect(f.connect).toHaveBeenCalledTimes(1)
    expect(f.statuses.at(-1)).toBe('paused')
  })

  it('stops on terminal access and capacity, preserving manual recovery', async () => {
    const f = fixture()
    f.sockets[0].message({ type: 'unavailable', reason: 'capacity' })
    await vi.advanceTimersByTimeAsync(300_000)
    expect(f.connect).toHaveBeenCalledTimes(1)
    expect(f.read).toHaveBeenCalledTimes(1)
    expect(f.statuses.at(-1)).toBe('capacity')
    f.active(false)
    f.active(true)
    expect(f.statuses.at(-1)).toBe('capacity')
    expect(f.connect).toHaveBeenCalledTimes(1)
    f.controller.retry()
    expect(f.connect).toHaveBeenCalledTimes(2)
    f.sockets[1].message({ type: 'unavailable', reason: 'access' })
    await vi.advanceTimersByTimeAsync(300_000)
    expect(f.connect).toHaveBeenCalledTimes(2)
    expect(f.statuses.at(-1)).toBe('paused')
  })

  it('uses a refused upgrade read to detect terminal session loss', async () => {
    const f = fixture(vi.fn(async () => { throw new ApiError(401, 'session_required') }))
    f.sockets[0].fail()
    await vi.advanceTimersByTimeAsync(30_000)
    expect(f.read).toHaveBeenCalledTimes(1)
    expect(f.connect).toHaveBeenCalledTimes(1)
    expect(f.statuses.at(-1)).toBe('paused')
  })

  it('caps repeated connection attempts until an explicit wake or retry', async () => {
    const connect = vi.fn(() => { throw new Error('offline service') })
    const statuses: RoomSyncStatus[] = []
    const controller = createRoomSync({ connect, read: async () => {}, active: () => true, online: () => true,
      status: value => statuses.push(value), random: () => 0.5 })
    controllers.push(controller)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(connect).toHaveBeenCalledTimes(5)
    expect(statuses.at(-1)).toBe('paused')
    controller.retry()
    expect(connect).toHaveBeenCalledTimes(6)
  })

  it('disconnects while hidden/offline and ignores obsolete callbacks', async () => {
    let finish!: () => void
    const read = vi.fn(async () => {})
      .mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    const f = fixture(read)
    f.sockets[0].message({ type: 'ready', revision: 4 })
    await vi.advanceTimersByTimeAsync(250)
    f.active(false)
    expect(f.sockets[0].close).toHaveBeenCalledTimes(1)
    f.sockets[0].message({ type: 'changed', revision: 5 })
    finish()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(read).toHaveBeenCalledTimes(1)
    expect(f.statuses.at(-1)).toBe('idle')
    f.active(true)
    f.sockets[1].message({ type: 'ready', revision: 4 })
    await vi.advanceTimersByTimeAsync(250)
    expect(read).toHaveBeenCalledTimes(2)
    f.online(false)
    expect(f.statuses.at(-1)).toBe('offline')
    await vi.advanceTimersByTimeAsync(300_000)
    expect(f.connect).toHaveBeenCalledTimes(2)
    f.online(true)
    expect(f.connect).toHaveBeenCalledTimes(3)
  })

  it('detects a silent half-open socket without client heartbeat messages', async () => {
    const f = fixture()
    f.sockets[0].message({ type: 'ready', revision: 1 })
    await vi.advanceTimersByTimeAsync(151_000)
    expect(f.connect).toHaveBeenCalledTimes(2)
    expect(f.sockets[0].close).toHaveBeenCalledTimes(1)
  })

  it('retains a trailing read when resume happens before the previous read finishes', async () => {
    let finish!: () => void
    const read = vi.fn(async () => {})
      .mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
    const f = fixture(read)
    f.sockets[0].message({ type: 'ready', revision: 1 })
    await vi.advanceTimersByTimeAsync(250)
    f.active(false)
    f.active(true)
    f.sockets[1].message({ type: 'ready', revision: 2 })
    f.sockets[1].message({ type: 'changed', revision: 3 })
    await vi.advanceTimersByTimeAsync(250)
    expect(read).toHaveBeenCalledTimes(1)
    finish()
    await vi.advanceTimersByTimeAsync(250)
    expect(read).toHaveBeenCalledTimes(2)
    expect(f.statuses.at(-1)).toBe('live')
  })

  it('removes all listeners and timers on route/identity/transfer teardown', async () => {
    const f = fixture()
    f.sockets[0].message({ type: 'ready', revision: 1 })
    f.controller.stop()
    f.sockets[0].message({ type: 'changed', revision: 2 })
    f.controller.wake()
    f.controller.retry()
    await vi.advanceTimersByTimeAsync(600_000)
    expect(f.read).not.toHaveBeenCalled()
    expect(f.connect).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('room query refresh', () => {
  it('refreshes exactly the subscribed overview or direct calculation, leaving history coordination alone', async () => {
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const room = vi.fn(async () => 1)
    const personal = vi.fn(async () => 1)
    const history = vi.fn(async () => 1)
    const other = vi.fn(async () => 1)
    const definitions = [
      { queryKey: roomKey('a', 'room'), queryFn: room },
      { queryKey: personalFinanceKey('a', 'room'), queryFn: personal, enabled: false },
      { queryKey: settlementRoundsKey('a', 'room'), queryFn: history },
      { queryKey: roomKey('b', 'room'), queryFn: other },
    ]
    const observers = definitions.map(options => new QueryObserver<number>(cache, options))
    const stops = observers.map(observer => observer.subscribe(() => {}))
    await vi.advanceTimersByTimeAsync(0)
    await refreshRoomViews(cache, 'a', 'room')
    expect([room.mock.calls.length, personal.mock.calls.length, history.mock.calls.length, other.mock.calls.length])
      .toEqual([2, 0, 1, 1])
    observers[1].setOptions({ ...definitions[1], enabled: true })
    await vi.advanceTimersByTimeAsync(0)
    await refreshRoomViews(cache, 'a', 'room')
    expect([room.mock.calls.length, personal.mock.calls.length, history.mock.calls.length]).toEqual([3, 1, 1])
    await refreshRoomViews(cache, 'a', 'room', () => true, undefined, true)
    expect([room.mock.calls.length, personal.mock.calls.length, history.mock.calls.length]).toEqual([3, 2, 1])
    stops.forEach(stop => stop())
    cache.clear()
  })

  it('joins a pre-event query without cancellation, then performs an authoritative trailing read', async () => {
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    let finish!: (value: number) => void
    const read = vi.fn(async () => 2).mockImplementationOnce(() => new Promise<number>(resolve => { finish = resolve }))
    const observer = new QueryObserver(cache, { queryKey: roomKey('a', 'room'), queryFn: read })
    const stop = observer.subscribe(() => {})
    const update = refreshRoomViews(cache, 'a', 'room')
    expect(read).toHaveBeenCalledTimes(1)
    finish(1)
    await update
    expect(read).toHaveBeenCalledTimes(2)
    expect(cache.getQueryData(roomKey('a', 'room'))).toBe(2)
    stop()
    cache.clear()
  })

  it('does not start a trailing query after visibility or actor scope ends', async () => {
    const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    let finish!: (value: number) => void
    let current = true
    const read = vi.fn(() => new Promise<number>(resolve => { finish = resolve }))
    const observer = new QueryObserver(cache, { queryKey: roomKey('a', 'room'), queryFn: read })
    const stop = observer.subscribe(() => {})
    const update = refreshRoomViews(cache, 'a', 'room', () => current)
    current = false
    finish(1)
    await update
    expect(read).toHaveBeenCalledTimes(1)
    stop()
    cache.clear()
  })
})

it('skips only an already acknowledged exact change and always rereads on subscribe', async () => {
  const cache = new QueryClient()
  const key = roomKey('a','room')
  const read = vi.fn(async () => ({syncRevision:7}))
  await cache.fetchQuery({queryKey:key,queryFn:read})
  const observer = new QueryObserver(cache,{queryKey:key,queryFn:read,staleTime:Infinity})
  const stop = observer.subscribe(()=>{})
  try {
    await refreshRoomViews(cache,'a','room',()=>true,7)
    expect(read).toHaveBeenCalledTimes(1)
    await refreshRoomViews(cache,'a','room')
    await refreshRoomViews(cache,'a','room',()=>true,8)
    expect(read).toHaveBeenCalledTimes(3)
  } finally {stop(); cache.clear()}
})

it('rechecks access on a terminal event even after exhausting transient read retries', async () => {
  const read = vi.fn(async () => {throw new ApiError(503,'unavailable')})
  const f = fixture(read)
  f.sockets[0].message({type:'ready',revision:1})
  await vi.advanceTimersByTimeAsync(10000)
  expect(read).toHaveBeenCalledTimes(3)
  f.sockets[0].message({type:'unavailable',reason:'room'})
  await vi.advanceTimersByTimeAsync(250)
  expect(read).toHaveBeenCalledTimes(4)
  expect(f.connect).toHaveBeenCalledTimes(1)
})
