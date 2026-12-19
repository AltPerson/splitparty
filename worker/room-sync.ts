import { isRoomSyncEvent, roomSyncCloseCodes, roomSyncGuestProtocolPrefix, roomSyncPong, roomSyncProtocol } from '../domain/room-sync'
import type { RoomSyncEvent } from '../domain/room-sync'
import { authenticatedSession } from './session-auth'
import type { WorkerEnv } from './environment'
import { apiError, isRecord, privateHeaders, readBody, requestGuard, validId } from './http-security'
import { getRoomSync, roomSubscriberLimit, validateRoomSubscribers } from './room-sync-store'
import type { AuthorizedRoomSubscriber } from './room-sync-store'

const repairInterval = 60_000
const guestConnectionLimit = 2
const roomHeader = 'X-SplitParty-Room'
const guestHeader = 'X-SplitParty-Guest'
const sessionHeader = 'X-SplitParty-Session'
const internalOrigin = 'https://room-sync.internal'
type Checkpoint = { room: string; revision: number; failures: number }
type Connection = { socket: WebSocket; identity: AuthorizedRoomSubscriber }

function terminal(socket: WebSocket): boolean {
  const value: unknown = socket.deserializeAttachment()
  return isRecord(value) && value.terminal === true
}

function openConnection(socket: WebSocket): boolean {
  return socket.readyState === 1 && !terminal(socket)
}

function closeConnection(socket: WebSocket, code: number, reason: string) {
  if (terminal(socket)) return
  const value: unknown = socket.deserializeAttachment()
  // Retain this tombstone across hibernation. Some runtimes can revive readyState
  // as OPEN while a peer has not completed the close handshake (workerd #7595).
  socket.serializeAttachment({ ...(isRecord(value) ? value : {}), terminal: true })
  socket.close(code, reason)
}

function attachment(socket: WebSocket): AuthorizedRoomSubscriber | undefined {
  const value: unknown = socket.deserializeAttachment()
  if (!isRecord(value) || !validId(value.guestId) || typeof value.hash !== 'string' || !/^[a-f0-9]{64}$/.test(value.hash) ||
      typeof value.expiresAt !== 'number' || !Number.isSafeInteger(value.expiresAt)) return
  return { guestId: value.guestId, hash: value.hash, expiresAt: value.expiresAt }
}

function emit(socket: WebSocket, event: RoomSyncEvent | typeof roomSyncPong) {
  if (!openConnection(socket)) return
  try { socket.send(typeof event === 'string' ? event : JSON.stringify(event)) }
  catch { closeConnection(socket, roomSyncCloseCodes.retry, 'reconnect') }
}

function finish(socket: WebSocket, reason: 'room' | 'access' | 'capacity') {
  if (!openConnection(socket)) return
  emit(socket, { type: 'unavailable', reason })
  closeConnection(socket, roomSyncCloseCodes[reason], reason)
}

/** A room has one serialized signal hub. D1 remains authoritative; no business data is stored here. */
export class RoomSync implements DurableObject {
  private tail: Promise<unknown> = Promise.resolve()

  constructor(private readonly ctx: DurableObjectState, private readonly env: WorkerEnv) {}

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.tail.then(operation)
    this.tail = result.catch(() => {})
    return result
  }

  private connections(): Connection[] {
    return this.ctx.getWebSockets().flatMap(socket => {
      if (!openConnection(socket)) return []
      const identity = attachment(socket)
      if (!identity) { closeConnection(socket, 1008, 'invalid subscription'); return [] }
      return [{ socket, identity }]
    })
  }

  private async clearIfEmpty() {
    if (this.connections().length) return false
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
    return true
  }

  private async schedule(deadline: number) {
    const next = Math.max(Date.now() + 1, deadline)
    const existing = await this.ctx.storage.getAlarm()
    // New writes and subscribers must not indefinitely postpone an existing repair.
    if (existing === null || next < existing) await this.ctx.storage.setAlarm(next)
  }

  private async reconcile(room: string, heartbeat = false) {
    const connections = this.connections()
    if (!connections.length) { await this.clearIfEmpty(); return }
    const snapshot = await getRoomSync(this.env.DB, room)
    if (!snapshot) {
      for (const { socket } of connections) finish(socket, 'room')
      await this.clearIfEmpty()
      return
    }
    const identities = connections.map(({ identity }) => identity)
    const authorized = await validateRoomSubscribers(this.env.DB, room, identities)
    const allowed = new Map(authorized.map(identity => [identity.hash, identity]))
    const active: Connection[] = []
    for (const { socket, identity } of connections) {
      // Socket callbacks can mark terminal while an auth read is in flight.
      // Never overwrite that tombstone with a refreshed expiry attachment.
      if (!openConnection(socket)) continue
      const current = allowed.get(identity.hash)
      if (!current || current.guestId !== identity.guestId) { finish(socket, 'access'); continue }
      if (current.expiresAt !== identity.expiresAt) socket.serializeAttachment(current)
      active.push({ socket, identity: current })
    }
    if (!active.length) { await this.clearIfEmpty(); return }
    const previous = await this.ctx.storage.get<Checkpoint>('checkpoint')
    if (previous && previous.room !== room) throw new Error('Room binding mismatch')
    const changed = snapshot.revision > (previous?.revision ?? -1)
    if (changed) {
      for (const { socket } of active) emit(socket, { type: 'changed', revision: snapshot.revision })
    } else if (heartbeat) {
      // This is outbound liveness after the existing repair/auth read, not client polling.
      for (const { socket } of active) emit(socket, roomSyncPong)
    }
    if (changed || previous?.failures) {
      // Checkpoint after fan-out: a crash can cause a harmless duplicate, never hide an unsent change.
      await this.ctx.storage.put('checkpoint', {
        room, revision: Math.max(snapshot.revision, previous?.revision ?? -1), failures: 0,
      } satisfies Checkpoint)
    }
    if (await this.clearIfEmpty()) return
    await this.schedule(Math.min(Date.now() + repairInterval, snapshot.expiresAt * 1000,
      ...active.map(({ identity }) => identity.expiresAt * 1000)))
  }

  private rejectedSubscription(reason: 'room' | 'access' | 'capacity') {
    // The ordinary outer Worker delivers the terminal protocol event. Accepting
    // even a rejected standard socket inside this DO could prevent hibernation
    // while a malicious peer withholds its close acknowledgment.
    return Response.json({ type: 'unavailable', reason } satisfies RoomSyncEvent, { status: 409, headers: privateHeaders })
  }

  fetch(request: Request): Promise<Response> {
    return this.serial(async () => {
      const url = new URL(request.url)
      const room = request.headers.get(roomHeader)
      if (url.origin !== internalOrigin || !validId(room)) return apiError(400, 'invalid_sync_request')
      if (url.pathname === '/notify' && request.method === 'POST') {
        // An unused room notification should not allocate durable state or start a polling loop.
        if (!this.connections().length) return new Response(null, { status: 204 })
        await this.reconcile(room)
        return new Response(null, { status: 204 })
      }
      if (url.pathname !== '/connect' || request.method !== 'GET' || request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return apiError(400, 'invalid_sync_request')
      }
      const guestId = request.headers.get(guestHeader)
      const hash = request.headers.get(sessionHeader)
      if (!validId(guestId) || !hash || !/^[a-f0-9]{64}$/.test(hash)) return apiError(400, 'invalid_sync_actor')
      const snapshot = await getRoomSync(this.env.DB, room)
      if (!snapshot) return this.rejectedSubscription('room')
      const [actor] = await validateRoomSubscribers(this.env.DB, room, [{ guestId, hash }])
      if (!actor) return this.rejectedSubscription('room')
      if (this.connections().length) await this.reconcile(room)
      // CLOSING sockets still consume a physical connection until the peer/runtime
      // releases them. Keep the hard cap independent of client close cooperation.
      const retained = this.ctx.getWebSockets().filter(socket => socket.readyState !== 3)
      if (retained.length >= roomSubscriberLimit || retained.filter(socket => attachment(socket)?.guestId === guestId).length >= guestConnectionLimit) {
        return this.rejectedSubscription('capacity')
      }
      if (actor.expiresAt * 1000 <= Date.now()) return this.rejectedSubscription('access')
      const previous = await this.ctx.storage.get<Checkpoint>('checkpoint')
      if (previous && previous.room !== room) return apiError(400, 'invalid_sync_room')
      const [client, server] = Object.values(new WebSocketPair())
      this.ctx.acceptWebSocket(server)
      server.serializeAttachment(actor)
      try {
        emit(server, { type: 'ready', revision: snapshot.revision })
        // A new client always resyncs after ready. Do not advance older clients' checkpoint here.
        if (!previous) await this.ctx.storage.put('checkpoint', { room, revision: snapshot.revision, failures: 0 } satisfies Checkpoint)
        await this.schedule(Math.min(Date.now() + repairInterval, snapshot.expiresAt * 1000, actor.expiresAt * 1000))
        return new Response(null, { status: 101, webSocket: client, headers: { ...privateHeaders, 'Sec-WebSocket-Protocol': roomSyncProtocol } })
      } catch (error) {
        closeConnection(server, roomSyncCloseCodes.retry, 'reconnect')
        throw error
      }
    })
  }

  alarm(): Promise<void> {
    return this.serial(async () => {
      if (await this.clearIfEmpty()) return
      const checkpoint = await this.ctx.storage.get<Checkpoint>('checkpoint')
      if (!checkpoint) {
        for (const { socket } of this.connections()) closeConnection(socket, roomSyncCloseCodes.retry, 'reconnect')
        await this.clearIfEmpty()
        return
      }
      // Rearm before I/O: later mutations do not move this deadline, and a failure cannot silently stop repair.
      await this.schedule(Date.now() + repairInterval)
      try { await this.reconcile(checkpoint.room, true) }
      catch {
        const failures = checkpoint.failures + 1
        console.warn('Room sync repair unavailable', { failures })
        if (failures >= 3) {
          // Never keep broadcasting on indefinitely stale authorization after a database outage.
          for (const { socket } of this.connections()) closeConnection(socket, roomSyncCloseCodes.retry, 'reconnect')
          await this.clearIfEmpty()
          return
        }
        await this.ctx.storage.put('checkpoint', { ...checkpoint, failures })
        await this.schedule(Date.now() + Math.min(repairInterval, 5_000 * 2 ** (failures - 1)))
      }
    })
  }

  webSocketMessage(socket: WebSocket): Promise<void> {
    // Clients cannot publish, renew a session or trigger D1 reads over the channel.
    if (terminal(socket)) return Promise.resolve()
    closeConnection(socket, 1008, 'receive only')
    return this.serial(async () => { await this.clearIfEmpty() })
  }

  webSocketClose(socket: WebSocket): Promise<void> {
    if (socket.readyState === 1 || socket.readyState === 2) closeConnection(socket, 1000, 'closed')
    return this.serial(async () => { await this.clearIfEmpty() })
  }

  webSocketError(socket: WebSocket): Promise<void> {
    closeConnection(socket, roomSyncCloseCodes.retry, 'reconnect')
    return this.serial(async () => { await this.clearIfEmpty() })
  }
}

export function roomSyncRoute(path: string): string | undefined {
  return path.match(/^\/api\/rooms\/([^/]+)\/live$/)?.[1]
}

export async function handleRoomSync(request: Request, url: URL, room: string, env?: WorkerEnv) {
  const rejected = requestGuard(request, url, 'GET', env?.ALLOW_LOCAL_HTTP)
  if (rejected) return rejected
  if (request.headers.get('Origin') !== url.origin) return apiError(403, 'invalid_origin')
  if (url.search || !(await readBody(request, 0))) return apiError(400, 'invalid_sync_request')
  if (!validId(room)) return apiError(404, 'room_not_found')
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') return apiError(426, 'websocket_required', { Upgrade: 'websocket' })
  const protocols = request.headers.get('Sec-WebSocket-Protocol')?.split(',').map(value => value.trim()) ?? []
  const guestProtocols = protocols.filter(value => value.startsWith(roomSyncGuestProtocolPrefix))
  const expectedGuest = guestProtocols[0]?.slice(roomSyncGuestProtocolPrefix.length)
  if (protocols.length !== 2 || !protocols.includes(roomSyncProtocol) || guestProtocols.length !== 1 || !validId(expectedGuest)) {
    return apiError(400, 'invalid_sync_protocol')
  }
  if (!env?.DB || !env.ROOM_SYNC) return apiError(503, 'sync_unavailable')
  try {
    const actor = await authenticatedSession(request, url, env, { renew: false })
    if (!actor) return apiError(401, 'session_required')
    if (actor.guestId !== expectedGuest) return apiError(409, 'identity_changed')
    // Only server-resolved identities enter the DO. Never forward user-supplied internal headers.
    const headers = { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': roomSyncProtocol,
      [roomHeader]: room, [guestHeader]: actor.guestId, [sessionHeader]: actor.hash }
    const response = await env.ROOM_SYNC.get(env.ROOM_SYNC.idFromName(room)).fetch(new Request(`${internalOrigin}/connect`, { headers }))
    if (response.status !== 409) return response
    const event: unknown = await response.json()
    if (!isRoomSyncEvent(event) || event.type !== 'unavailable') return apiError(503, 'sync_unavailable')
    const [client, server] = Object.values(new WebSocketPair())
    server.accept()
    server.send(JSON.stringify(event))
    server.close(roomSyncCloseCodes[event.reason], event.reason)
    return new Response(null, { status: 101, webSocket: client, headers: { ...privateHeaders, 'Sec-WebSocket-Protocol': roomSyncProtocol } })
  } catch { return apiError(503, 'sync_unavailable') }
}

export type NotificationContext = Pick<ExecutionContext, 'waitUntil'>

// Room and settlement actions still identify their target from the request or invitation receipt.
export async function notifyRoomAfterResponse(request: Request, response: Response, env?: WorkerEnv, ctx?: NotificationContext) {
  if (!env?.ROOM_SYNC || !response.ok || request.method === 'GET' || request.method === 'HEAD') return response
  const path = new URL(request.url).pathname
  let room = path.match(/^\/api\/rooms\/([^/]+)\/(?:settlements|participants|delete|membership|remove-profile|rename-profile|rename)$/)?.[1]
  if (path === '/api/invitations/join' || path === '/api/invitations/restore') {
    try {
      const body: unknown = await response.clone().json()
      if (isRecord(body) && validId(body.roomId)) room = body.roomId
    } catch { /* A failed receipt read cannot turn a successful mutation into a failure. */ }
  }
  if (validId(room)) await notifyRoom(room, env, ctx)
  return response
}

/** Notification failure is independent of the committed HTTP result. A room alarm repairs missed signals. */
export async function notifyRoom(room: string, env?: WorkerEnv, ctx?: NotificationContext) {
  const namespace = env?.ROOM_SYNC
  if (!namespace) return
  const notify = (async () => {
    const result = await namespace.get(namespace.idFromName(room)).fetch(new Request(`${internalOrigin}/notify`, {
      method: 'POST', headers: { [roomHeader]: room },
    }))
    if (!result.ok) throw new Error('Notification refused')
  })().catch(() => {
    // No IDs, financial data or credentials in infrastructure diagnostics.
    console.warn('Room sync notification deferred to repair')
  })
  try {
    if (ctx) ctx.waitUntil(notify)
    else await notify
  } catch { /* A disposed execution context also cannot change the committed response. */ }
}
