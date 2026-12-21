import { isRoomSyncEvent, roomSyncCloseCodes, roomSyncGuestProtocolPrefix, roomSyncProtocol } from '../../domain/room-sync'
import type { WorkerEnv } from '../environment'
import { apiError, privateHeaders, readBody, requestGuard, validId } from '../http/http-security'
import { guestHeader, internalOrigin, roomHeader, sessionHeader } from './room-sync'
import { authenticatedSession } from '../identity/session-auth'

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
