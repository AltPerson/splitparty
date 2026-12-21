import { isRoomSyncEvent, roomSyncCloseCodes, roomSyncPong } from '../../domain/room-sync'
import { ApiError } from '../transport/api'

export type RoomSyncStatus = 'idle' | 'connecting' | 'live' | 'retrying' | 'paused' | 'offline' | 'capacity'
export type RoomSocket = Pick<WebSocket, 'addEventListener' | 'removeEventListener' | 'close'>

type Options = {
  connect: () => RoomSocket
  read: (changedRevision?: number) => Promise<void>
  active: () => boolean
  online: () => boolean
  status: (value: RoomSyncStatus) => void
  random?: () => number
  retryAt?: () => number | undefined
}

const coalesceMs = 250
const readyTimeoutMs = 10_000
// Successful server repairs send a pong. Two missed 60s repairs allow for scheduling jitter.
const livenessTimeoutMs = 150_000
const maximumFailures = 5
const maximumReadFailures = 3

export function createRoomSync(options: Options) {
  let stopped = false
  let socket: RoomSocket | undefined
  let detach: (() => void) | undefined
  let ready = false
  let readyAt = 0
  let revision = -1
  let blocked: 'capacity' | 'paused' | undefined
  let failures = 0
  let readFailures = 0
  let reading = false
  let dirty = false
  let pendingRevision: number | undefined
  let nextReadAt = 0
  let serverRetryAt = 0
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let healthTimer: ReturnType<typeof setTimeout> | undefined
  let readTimer: ReturnType<typeof setTimeout> | undefined

  const active = () => !stopped && options.active() && options.online()
  const status = (value: RoomSyncStatus) => { if (!stopped) options.status(value) }
  const readDeadline = () => Math.max(serverRetryAt, options.retryAt?.() ?? 0)
  const backoff = (attempt: number) => Math.min(30_000,
    1000 * 2 ** Math.min(attempt - 1, 5) * (0.8 + (options.random ?? Math.random)() * 0.4))

  function disconnect() {
    clearTimeout(healthTimer)
    detach?.()
    detach = undefined
    const previous = socket
    socket = undefined
    ready = false
    try { previous?.close(1000, 'inactive') } catch { /* A failed handshake may already be closed. */ }
  }

  function scheduleRead() {
    clearTimeout(readTimer)
    readTimer = undefined
    if (!active() || !dirty || reading || readFailures >= maximumReadFailures) return
    readTimer = setTimeout(() => void refresh(), Math.min(2_147_483_647,
      Math.max(coalesceMs, nextReadAt - Date.now(), readDeadline() - Date.now())))
  }

  function requestRead(changedRevision?: number) {
    // A subscribe, recovery or manual read must win over a coalesced change.
    pendingRevision = dirty && pendingRevision === undefined ? undefined : changedRevision
    dirty = true
    // Do not move an existing coalescing deadline on every event in a continuous burst.
    if (readTimer === undefined) scheduleRead()
  }

  async function refresh() {
    readTimer = undefined
    if (!active() || reading) return
    // Another room read can extend the hold after this timer was scheduled.
    if (readDeadline() > Date.now()) { scheduleRead(); return }
    const expected = pendingRevision
    pendingRevision = undefined
    dirty = false
    reading = true
    try {
      await options.read(expected)
      if (!active()) return
      readFailures = 0
      nextReadAt = 0
      if (ready && !blocked) status('live')
    } catch (error) {
      if (error instanceof ApiError && error.status === 429) {
        serverRetryAt = Math.max(serverRetryAt, error.retryAt ?? Date.now() + 60_000)
      }
      if (!active()) return
      if (error instanceof ApiError && ([401, 403, 404].includes(error.status) || error.code === 'identity_changed')) {
        blocked = 'paused'
        dirty = false
        clearTimeout(reconnectTimer)
        disconnect()
        status('paused')
        return
      }
      readFailures++
      pendingRevision = undefined
      dirty = true
      nextReadAt = Math.max(Date.now() + backoff(readFailures), error instanceof ApiError ? error.retryAt ?? 0 : 0)
      status(readFailures >= maximumReadFailures ? 'paused' : 'retrying')
    } finally {
      reading = false
      scheduleRead()
    }
  }

  function failed() {
    if (!socket) return
    if (ready && Date.now() - readyAt >= 60_000) failures = 0
    disconnect()
    if (!active()) return
    requestRead() // A refused upgrade hides HTTP status; the scoped GET detects lost access.
    failures++
    status(failures >= maximumFailures ? 'paused' : 'retrying')
    if (!blocked && failures < maximumFailures) reconnectTimer = setTimeout(connect, backoff(failures))
  }

  function watchHealth(delay: number) {
    clearTimeout(healthTimer)
    healthTimer = setTimeout(failed, delay)
  }

  function connect() {
    reconnectTimer = undefined
    if (!active() || socket || blocked || failures >= maximumFailures) return
    status(failures ? 'retrying' : 'connecting')
    let current: RoomSocket
    try { current = options.connect() }
    catch {
      failures++
      requestRead()
      status(failures >= maximumFailures ? 'paused' : 'retrying')
      if (failures < maximumFailures) reconnectTimer = setTimeout(connect, backoff(failures))
      return
    }
    socket = current
    const isCurrent = () => !stopped && socket === current
    const unavailable = (reason: 'room' | 'access' | 'capacity') => {
      blocked = reason === 'capacity' ? 'capacity' : 'paused'
      clearTimeout(reconnectTimer)
      disconnect()
      status(reason === 'capacity' ? 'capacity' : 'paused')
      // A terminal authorization signal takes priority over an earlier read outage.
      readFailures = 0
      nextReadAt = 0
      clearTimeout(readTimer)
      readTimer = undefined
      requestRead()
    }
    const message = (event: MessageEvent) => {
      if (!isCurrent()) return
      if (event.data === roomSyncPong) { watchHealth(livenessTimeoutMs); return }
      let value: unknown
      try {
        if (typeof event.data !== 'string' || event.data.length > 512) throw new Error('Invalid event')
        value = JSON.parse(event.data)
      } catch { failed(); return }
      if (!isRoomSyncEvent(value)) { failed(); return }
      if (value.type === 'unavailable') { unavailable(value.reason); return }
      watchHealth(livenessTimeoutMs)
      if (value.type === 'ready') {
        ready = true
        readyAt = Date.now()
        revision = Math.max(revision, value.revision)
        requestRead() // Always reconcile after subscription, including reconnect at the same revision.
      } else if (!ready) {
        failed()
      } else if (value.revision > revision) {
        revision = value.revision
        requestRead(revision)
      }
    }
    const closed = (event: CloseEvent) => {
      if (!isCurrent()) return
      if (event.code === roomSyncCloseCodes.capacity) unavailable('capacity')
      else if (event.code === roomSyncCloseCodes.access) unavailable('access')
      else if (event.code === roomSyncCloseCodes.room) unavailable('room')
      else failed()
    }
    const error = () => { if (isCurrent()) failed() }
    current.addEventListener('message', message)
    current.addEventListener('close', closed)
    current.addEventListener('error', error)
    detach = () => {
      current.removeEventListener('message', message)
      current.removeEventListener('close', closed)
      current.removeEventListener('error', error)
    }
    watchHealth(readyTimeoutMs)
  }

  function wake() {
    if (stopped) return
    if (!active()) {
      clearTimeout(reconnectTimer)
      clearTimeout(readTimer)
      readTimer = undefined
      disconnect()
      status(options.online() ? 'idle' : 'offline')
      return
    }
    if (blocked) { status(blocked); scheduleRead(); return }
    if (socket) {
      if (readFailures >= maximumReadFailures) { readFailures = 0; nextReadAt = 0; requestRead() }
      return
    }
    clearTimeout(reconnectTimer)
    failures = 0
    readFailures = 0
    nextReadAt = 0
    connect()
  }

  function retry() {
    if (stopped) return
    blocked = undefined
    failures = 0
    readFailures = 0
    nextReadAt = 0
    clearTimeout(reconnectTimer)
    requestRead()
    if (active() && !socket) connect()
  }

  function stop() {
    stopped = true
    clearTimeout(reconnectTimer)
    clearTimeout(readTimer)
    disconnect()
  }

  wake()
  return { wake, retry, stop }
}
