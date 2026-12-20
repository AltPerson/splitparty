import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RoomSync, handleRoomSync, notifyRoomAfterResponse } from './room-sync'
import { authenticatedSession } from './session-auth'
import type { WorkerEnv } from './environment'
import { getRoomSync, validateRoomSubscribers } from './room-sync-store'
import { roomSyncProtocol } from '../domain/room-sync'

vi.mock('./room-sync-store', () => ({
  roomSubscriberLimit: 30, getRoomSync: vi.fn(), validateRoomSubscribers: vi.fn(),
}))
vi.mock('./session-auth', () => ({ authenticatedSession: vi.fn() }))

const room = '00000000-0000-4000-8000-000000000001'
const guestId = '00000000-0000-4000-8000-000000000002'
const otherId = '00000000-0000-4000-8000-000000000003'
const actor = { guestId, hash: 'a'.repeat(64), expiresAt: 2_000_000_000 }
const other = { guestId: otherId, hash: 'b'.repeat(64), expiresAt: 2_000_000_000 }
const env = { DB: {} } as WorkerEnv
const notifyRequest = () => new Request('https://room-sync.internal/notify', {
  method: 'POST', headers: { 'X-SplitParty-Room': room },
})

class Socket {
  readyState = 1
  messages: string[] = []
  accept = vi.fn()
  closeCalls = 0
  closed?: { code: number; reason: string }
  constructor(public data: typeof actor & { terminal?: true } = actor, private readonly events: string[] = []) {}
  deserializeAttachment() { return this.data }
  serializeAttachment(data: typeof actor & { terminal?: true }) { this.data = data }
  send(message: string) { this.events.push('send'); this.messages.push(message) }
  close(code: number, reason: string) { this.closeCalls++; this.readyState = 2; this.closed = { code, reason } }
}

function fixture(sockets?: Socket[]) {
  const events: string[] = []
  const active = sockets ?? [new Socket(actor, events), new Socket(other, events)]
  let checkpoint: { room: string; revision: number; failures: number } | undefined = { room, revision: 1, failures: 0 }
  let nextAlarm: number | null = null
  let failCheckpoint = false
  const storage = {
    get: vi.fn(async () => checkpoint),
    put: vi.fn(async (_key: string, value: typeof checkpoint) => {
      events.push('checkpoint')
      if (failCheckpoint) { failCheckpoint = false; throw new Error('storage interrupted') }
      checkpoint = value
    }),
    getAlarm: vi.fn(async () => nextAlarm),
    setAlarm: vi.fn(async (value: number) => { nextAlarm = value }),
    deleteAlarm: vi.fn(async () => { nextAlarm = null }),
    deleteAll: vi.fn(async () => { checkpoint = undefined }),
  }
  const acceptWebSocket = vi.fn((socket: Socket) => { active.push(socket) })
  const ctx = { getWebSockets: () => active, acceptWebSocket, storage } as unknown as DurableObjectState
  return {
    active, events, storage, hub: new RoomSync(ctx, env), ctx, acceptWebSocket,
    checkpoint: () => checkpoint,
    nextAlarm: () => nextAlarm,
    setAlarm: (value: number | null) => { nextAlarm = value },
    failNextCheckpoint: () => { failCheckpoint = true },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(1_800_000_000_000)
  vi.mocked(getRoomSync).mockResolvedValue({ revision: 2, expiresAt: actor.expiresAt })
  vi.mocked(validateRoomSubscribers).mockResolvedValue([actor, other])
  vi.mocked(authenticatedSession).mockResolvedValue(actor)
})
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('room signal repair', () => {
  it('repairs a committed change with a lost notification, then sends only liveness for an unchanged revision', async () => {
    const f = fixture()
    await f.hub.alarm()
    expect(f.active.map(s => s.messages)).toEqual([
      [JSON.stringify({ type: 'changed', revision: 2 })],
      [JSON.stringify({ type: 'changed', revision: 2 })],
    ])
    expect(f.events).toEqual(['send', 'send', 'checkpoint'])
    expect(f.checkpoint()?.revision).toBe(2)
    await f.hub.alarm()
    expect(f.active.map(s => s.messages.at(-1))).toEqual(['pong', 'pong'])
    expect(f.storage.put).toHaveBeenCalledTimes(1)
    expect(authenticatedSession).not.toHaveBeenCalled()
  })

  it('arms repair before reading D1 and clears a transient failure on the next alarm', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const f = fixture()
    f.setAlarm(null)
    let armed: number | null = null
    vi.mocked(getRoomSync).mockImplementationOnce(async () => {
      armed = f.nextAlarm()
      throw new Error('read interrupted')
    })
    await f.hub.alarm()
    expect(armed).toBe(Date.now() + 60_000)
    expect(f.nextAlarm()).toBe(Date.now() + 5_000)
    expect(f.checkpoint()?.failures).toBe(1)
    expect(f.active[0].messages).toEqual([])
    f.setAlarm(null)
    await f.hub.alarm()
    expect(f.checkpoint()).toMatchObject({ revision: 2, failures: 0 })
    expect(f.active[0].messages).toEqual([JSON.stringify({ type: 'changed', revision: 2 })])
  })

  it('restores the checkpoint and attachments after a new object instance', async () => {
    const f = fixture()
    await f.hub.alarm()
    const woken = new RoomSync(f.ctx, env)
    vi.mocked(getRoomSync).mockResolvedValue({ revision: 3, expiresAt: actor.expiresAt })
    await woken.alarm()
    expect(f.active[0].messages.at(-1)).toBe(JSON.stringify({ type: 'changed', revision: 3 }))
    expect(f.checkpoint()?.revision).toBe(3)
  })

  it('repeats a harmless signal if checkpoint persistence fails after fan-out', async () => {
    const f = fixture()
    f.failNextCheckpoint()
    await expect(f.hub.fetch(notifyRequest())).rejects.toThrow('storage interrupted')
    expect(f.active[0].messages).toHaveLength(1)
    expect(f.checkpoint()?.revision).toBe(1)
    await f.hub.alarm()
    expect(f.active[0].messages).toHaveLength(2)
    expect(f.checkpoint()?.revision).toBe(2)
  })

  it('rechecks revoked sessions even if the room revision did not change', async () => {
    const f = fixture()
    vi.mocked(getRoomSync).mockResolvedValue({ revision: 1, expiresAt: actor.expiresAt })
    vi.mocked(validateRoomSubscribers).mockResolvedValue([actor])
    await f.hub.alarm()
    expect(f.active[1].closed).toEqual({ code: 4001, reason: 'access' })
    expect(f.active[0].messages).toEqual(['pong'])
    expect(f.storage.put).not.toHaveBeenCalled()
  })

  it('does not publish an unchanged/no-op notification or postpone the existing repair', async () => {
    const f = fixture()
    const earlier = Date.now() + 5_000
    f.setAlarm(earlier)
    vi.mocked(getRoomSync).mockResolvedValue({ revision: 1, expiresAt: actor.expiresAt })
    const response = await f.hub.fetch(notifyRequest())
    expect(response.status).toBe(204)
    expect(f.active[0].messages).toHaveLength(0)
    expect(f.storage.put).not.toHaveBeenCalled()
    expect(f.storage.setAlarm).not.toHaveBeenCalled()
    expect(f.nextAlarm()).toBe(earlier)
  })

  it('does not allocate durable metadata, read D1, or start an alarm for a room with no subscribers', async () => {
    const f = fixture([])
    expect((await f.hub.fetch(notifyRequest())).status).toBe(204)
    expect(getRoomSync).not.toHaveBeenCalled()
    expect(validateRoomSubscribers).not.toHaveBeenCalled()
    expect(f.storage.put).not.toHaveBeenCalled()
    expect(f.storage.setAlarm).not.toHaveBeenCalled()
  })

  it('closes a deleted/expired room and clears metadata instead of keeping its loop alive', async () => {
    const f = fixture()
    vi.mocked(getRoomSync).mockResolvedValue(null)
    await f.hub.alarm()
    expect(f.active.map(s => s.closed?.code)).toEqual([4004, 4004])
    expect(f.checkpoint()).toBeUndefined()
    expect(f.nextAlarm()).toBeNull()
    expect(validateRoomSubscribers).not.toHaveBeenCalled()
  })

  it('does not treat a D1 error as deletion and bounds failed authorization repair', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const f = fixture()
    vi.mocked(getRoomSync).mockRejectedValue(new Error('db unavailable'))
    await f.hub.alarm()
    expect(f.checkpoint()).toEqual({ room, revision: 1, failures: 1 })
    expect(f.nextAlarm()).toBe(Date.now() + 5_000)
    expect(f.active[0].messages).toHaveLength(0)
    f.setAlarm(null)
    await f.hub.alarm()
    expect(f.nextAlarm()).toBe(Date.now() + 10_000)
    f.setAlarm(null)
    await f.hub.alarm()
    expect(f.active.map(s => s.closed?.code)).toEqual([1013, 1013])
    expect(f.nextAlarm()).toBeNull()
    expect(f.checkpoint()).toBeUndefined()
  })

  it('does not let application frames trigger reads or renew a session', async () => {
    const f = fixture([new Socket(actor)])
    await f.hub.webSocketMessage(f.active[0] as unknown as WebSocket)
    expect(f.active[0].closed?.code).toBe(1008)
    expect(getRoomSync).not.toHaveBeenCalled()
    expect(validateRoomSubscribers).not.toHaveBeenCalled()
    expect(f.nextAlarm()).toBeNull()
  })

  it('never revives or closes a terminal attachment again when hibernation reports OPEN', async () => {
    const socket = new Socket(actor)
    const f = fixture([socket])
    await f.hub.webSocketMessage(socket as unknown as WebSocket)
    expect(socket.data.terminal).toBe(true)
    expect(socket.closeCalls).toBe(1)
    socket.readyState = 1 // Reproduce the workerd #7595 restoration failure.
    const woken = new RoomSync(f.ctx, env)
    await woken.alarm()
    await woken.fetch(notifyRequest())
    const cleanupCalls = f.storage.deleteAll.mock.calls.length
    await woken.webSocketMessage(socket as unknown as WebSocket)
    expect(f.storage.deleteAll).toHaveBeenCalledTimes(cleanupCalls)
    expect(socket.closeCalls).toBe(1)
    expect(socket.messages).toEqual([])
    expect(getRoomSync).not.toHaveBeenCalled()
    expect(validateRoomSubscribers).not.toHaveBeenCalled()
    expect(f.checkpoint()).toBeUndefined()
    expect(f.nextAlarm()).toBeNull()
  })

  it('preserves a terminal attachment when a socket closes during the authorization read', async () => {
    const socket = new Socket(actor)
    const f = fixture([socket])
    let enter!: () => void
    let release!: (value: typeof actor[]) => void
    const entered = new Promise<void>(resolve => { enter = resolve })
    vi.mocked(validateRoomSubscribers).mockImplementationOnce(() => new Promise(resolve => { release = resolve; enter() }))
    const notified = f.hub.fetch(notifyRequest())
    await entered
    const closed = f.hub.webSocketMessage(socket as unknown as WebSocket)
    release([{ ...actor, expiresAt: actor.expiresAt + 60 }])
    await Promise.all([notified, closed])
    expect(socket.data.terminal).toBe(true)
    expect(socket.closeCalls).toBe(1)
    expect(socket.messages).toEqual([])
    expect(f.nextAlarm()).toBeNull()
  })

  it('does not send or close twice when a socket closes during checkpoint loading', async () => {
    const socket = new Socket(actor)
    const f = fixture([socket])
    let enter!: () => void
    let release!: () => void
    const entered = new Promise<void>(resolve => { enter = resolve })
    const pending = new Promise<void>(resolve => { release = resolve })
    f.storage.get.mockImplementationOnce(async () => { enter(); await pending; return f.checkpoint() })
    const notified = f.hub.fetch(notifyRequest())
    await entered
    const closed = f.hub.webSocketMessage(socket as unknown as WebSocket)
    release()
    await Promise.all([notified, closed])
    expect(socket.data.terminal).toBe(true)
    expect(socket.closeCalls).toBe(1)
    expect(socket.messages).toEqual([])
    expect(f.nextAlarm()).toBeNull()
  })
})

function stubUpgrade() {
  const pairs: { 0: Socket; 1: Socket }[] = []
  vi.stubGlobal('WebSocketPair', class {
    0 = new Socket()
    1 = new Socket()
    constructor() { pairs.push(this) }
  })
  // Node's Response forbids 101. Only the upgrade envelope is stubbed; the real
  // outer handler still validates the internal refusal and sends/closes its pair.
  vi.stubGlobal('Response', class {
    status: number
    constructor(_body: unknown, init: { status: number }) { this.status = init.status }
  })
  return pairs
}

function publicUpgrade(headers: Record<string, string> = {}) {
  return new Request(`https://example.test/api/rooms/${room}/live`, { headers: {
    Upgrade: 'websocket', Origin: 'https://example.test',
    'Sec-WebSocket-Protocol': `${roomSyncProtocol}, guest.${guestId}`, ...headers,
  } })
}

describe('room socket boundary', () => {
  it.each(['guest', 'room'])('counts retained CLOSING sockets against the %s cap without accepting a new hibernating socket', async scope => {
    const count = scope === 'guest' ? 2 : 30
    const sockets = Array.from({ length: count }, () => new Socket({ ...(scope === 'guest' ? actor : other), terminal: true }))
    for (const socket of sockets) socket.readyState = 2
    const f = fixture(sockets)
    const response = await f.hub.fetch(new Request('https://room-sync.internal/connect', { headers: {
      Upgrade: 'websocket', 'X-SplitParty-Room': room, 'X-SplitParty-Guest': guestId, 'X-SplitParty-Session': actor.hash,
    } }))
    expect(response.status).toBe(409)
    expect(await response.json()).toEqual({ type: 'unavailable', reason: 'capacity' })
    expect(f.acceptWebSocket).not.toHaveBeenCalled()
    expect(f.active).toHaveLength(count)
    expect(f.storage.put).not.toHaveBeenCalled()
    expect(f.storage.setAlarm).not.toHaveBeenCalled()
  })

  it('delivers a terminal refusal from the outer Worker without attaching a socket to the DO', async () => {
    const response = Response.json({ type: 'unavailable', reason: 'capacity' }, { status: 409 })
    const stub = { fetch: vi.fn(async () => response) }
    const configured = { ...env, ROOM_SYNC: { idFromName: () => room, get: () => stub } } as unknown as WorkerEnv
    const pairs = stubUpgrade()
    const request = publicUpgrade()
    expect((await handleRoomSync(request, new URL(request.url), room, configured)).status).toBe(101)
    expect(stub.fetch).toHaveBeenCalledOnce()
    expect(pairs[0][1].accept).toHaveBeenCalledOnce()
    expect(pairs[0][1].messages).toEqual([JSON.stringify({ type: 'unavailable', reason: 'capacity' })])
    expect(pairs[0][1].closed).toEqual({ code: 4008, reason: 'capacity' })
  })

  it('requires the exact Origin before resolving credentials', async () => {
    const request = publicUpgrade({ Origin: 'https://other.test' })
    expect((await handleRoomSync(request, new URL(request.url), room, env)).status).toBe(403)
    expect(authenticatedSession).not.toHaveBeenCalled()
  })

  it('checks the expected identity and forwards only server-bound actor headers', async () => {
    const forwarded: Request[] = []
    const stub = { fetch: async (request: Request) => { forwarded.push(request); return new Response(null, { status: 204 }) } }
    const configured = { ...env, ROOM_SYNC: { idFromName: () => room, get: () => stub } } as unknown as WorkerEnv
    const request = publicUpgrade({ 'X-SplitParty-Guest': otherId, 'X-SplitParty-Session': 'stolen' })
    expect((await handleRoomSync(request, new URL(request.url), room, configured)).status).toBe(204)
    expect(authenticatedSession).toHaveBeenCalledWith(request, new URL(request.url), configured, { renew: false })
    expect(forwarded[0].headers.get('X-SplitParty-Guest')).toBe(guestId)
    expect(forwarded[0].headers.get('X-SplitParty-Session')).toBe(actor.hash)
    const mismatched = publicUpgrade({ 'Sec-WebSocket-Protocol': `${roomSyncProtocol}, guest.${otherId}` })
    expect((await handleRoomSync(mismatched, new URL(mismatched.url), room, configured)).status).toBe(409)
    expect(forwarded).toHaveLength(1)
  })

  it('preserves the receipt when the context refuses the notification task', async () => {
    const response = Response.json({ round: { id: 'saved' } }, { status: 201 })
    const request = new Request(`https://example.test/api/rooms/${room}/settlements`, { method: 'POST' })
    const fetch = vi.fn(async () => new Response(null, { status: 204 }))
    const configured = { ...env, ROOM_SYNC: { idFromName: () => room, get: () => ({ fetch }) } } as unknown as WorkerEnv
    let scheduled: Promise<unknown> | undefined
    const ctx = {
      waitUntil(task: Promise<unknown>) {
        scheduled = task
        throw new Error('Context disposed')
      },
    }
    expect(await notifyRoomAfterResponse(request, response, configured, ctx)).toBe(response)
    expect(fetch).toHaveBeenCalledOnce()
    expect(scheduled).toBeInstanceOf(Promise)
    await scheduled
  })

  it('excludes read-only previews, GET requests and refused writes from notifications', async () => {
    const get = vi.fn()
    const configured = { ...env, ROOM_SYNC: { idFromName: () => room, get } } as unknown as WorkerEnv
    const cases = [
      { path: `/api/rooms/${room}/settlements/preview`, method: 'POST', status: 200 },
      { path: '/api/invitations/preview', method: 'POST', status: 200 },
      { path: `/api/rooms/${room}/settlements`, method: 'GET', status: 200 },
      { path: `/api/rooms/${room}/settlements`, method: 'POST', status: 409 },
    ]
    for (const { path, method, status } of cases) {
      await notifyRoomAfterResponse(new Request(`https://example.test${path}`, { method }), new Response(null, { status }), configured)
    }
    expect(get).not.toHaveBeenCalled()
  })
})
