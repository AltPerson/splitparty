// Real local workerd/D1/SQLite Durable Objects. The loopback proxy is test infrastructure.
import { expenseCreateProtocol, financialProtocol, financialProtocolHeader } from '../../domain/financial-protocol.ts'
import { createMiniflare } from '../miniflare.mjs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { channel } from 'node:diagnostics_channel'
import { isRoomSyncEvent, roomSyncPong } from '../../domain/room-sync.ts'
import process from 'node:process'
import console from 'node:console'
import { createRequire } from 'node:module'
import { readFileSync, readdirSync, existsSync, statSync, writeFileSync } from 'node:fs'
import { resolve, join, extname, sep } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { setTimeout, clearTimeout } from 'node:timers'
import { createServer } from 'node:http'
import { Buffer } from 'node:buffer'

export const source = resolve(fileURLToPath(new URL('../..', import.meta.url)))
export const require = createRequire(join(source, 'package.json'))

// Each fixture call represents a new purchase unless the test overrides the key.
export function financeHeaders(method, path) {
  return method === 'POST' && path.endsWith('/expenses')
    ? { [financialProtocolHeader]: expenseCreateProtocol, 'Idempotency-Key': globalThis.crypto.randomUUID() }
    : { [financialProtocolHeader]: financialProtocol }
}

// A failed or stalled close must not prevent release of another resource.
export async function closeResources(resources, primary, timeout = 5000) {
  const results = await Promise.allSettled(Object.entries(resources).map(async ([name, close]) => {
    let timer
    try {
      await Promise.race([close(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Deadline exceeded')), timeout)
      })])
    } catch (cause) {
      throw new Error(`Realtime teardown failed for ${name}: ${cause.message}`, { cause })
    } finally {
      clearTimeout(timer)
    }
  }))
  const errors = results.filter(result => result.status === 'rejected').map(result => result.reason)
  if (primary) errors.unshift(primary)
  if (errors.length === 1) throw errors[0]
  if (errors.length) throw new AggregateError(errors, 'Realtime cleanup failed', { cause: errors[0] })
}

// Miniflare and Playwright can stall before returning an object to close.
// Only retain direct workerd/Chromium children spawned in this runner's async context.
// The shared esbuild service and processes belonging to other callers are excluded.
const owner = new AsyncLocalStorage()
function recordChild({ process: child }, children) {
  child.once('spawn', () => {
    if (!child.spawnargs.includes('--remote-debugging-pipe') &&
      !(/[\\/]workerd(\.exe)?$/.test(child.spawnfile) && child.spawnargs.includes('serve'))) return
    children.set(child, new Promise(resolve => child.once('close', () => {
      children.delete(child)
      resolve()
    })))
  })
}

// Standalone probes publish one verdict, only after all cleanup has settled.
export async function runReport(check, setup) {
  let report, failure
  try {
    report = await runRealtime(check, { setup })
  } catch (error) {
    failure = error
    report = { result: 'FAIL', error: error.message }
  }
  const json = JSON.stringify(report, null, 2)
  if (process.argv[2]) writeFileSync(process.argv[2], json + '\n')
  console.log(json)
  if (failure) throw failure
}

// Install signal handlers before allocating anything. A fixture owns its Worker,
// while the browser (if any) spans the whole invocation.
export async function runRealtime(check, { assets, setup, fixtures = [undefined], limits = {} } = {}) {
  const stop = new globalThis.AbortController()
  const { signal } = stop
  const resources = {}
  const children = new Map()
  const spawned = channel('child_process')
  const observe = message => {
    if (owner.getStore() === children) recordChild(message, children)
  }
  spawned.subscribe(observe)
  let current = 'setup'
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(name => {
    const interrupt = () => stop.abort(new Error('Interrupted by ' + name + ' during ' + current))
    process.on(name, interrupt)
    return () => process.off(name, interrupt)
  })

  async function phase(name, run) {
    current = name
    signal.throwIfAborted()
    const time = limits[name] ?? (name === 'execution' ? 180_000 : 30_000)
    const timer = setTimeout(() => stop.abort(new Error('Deadline exceeded')), time)
    const interrupted = Promise.withResolvers()
    const abort = () => interrupted.reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    try {
      return await Promise.race([owner.run(children, run), interrupted.promise])
    } catch (cause) {
      throw new Error(`Realtime ${name} failed: ${cause.message}`, { cause })
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
    }
  }

  let failure, result
  try {
    if (setup) await phase('setup', () => setup(resources, signal))
    for (const fixture of fixtures) {
      const local = {}
      let error
      try {
        const worker = await phase('setup', () => startWorker(local, signal))
        const runtime = await phase('readiness', () => startProxy(worker, local, stop, assets))
        result = await phase('execution', () => check(runtime, fixture, local))
      } catch (cause) {
        error = cause
      }
      current = 'teardown'
      await closeResources(local, error, limits.teardown)
    }
  } catch (error) {
    failure = error
  }
  try {
    current = 'teardown'
    await closeResources(resources, failure ?? signal.reason, limits.teardown).catch(error => { failure = error })
    // Teardown deadlines bound graceful shutdown. A timeout is still a failure
    // after forced termination, and callers must not return while children live.
    if (children.size) {
      await closeResources({ processes: () => Promise.all([...children].map(([child, closed]) => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
        return closed
      })) }, failure)
    }
    if (failure) throw failure
    signal.throwIfAborted()
    return result
  } finally {
    spawned.unsubscribe(observe)
    for (const unsubscribe of signals) unsubscribe()
  }
}

async function startWorker(local, signal) {
  const { Miniflare, convertV4MiniflareOptions } = require('miniflare')
  const { build } = require('esbuild')
  const bundle = async root => (await build({ entryPoints: [join(root, 'test/realtime/worker.ts')], bundle: true,
    write: false, format: 'esm', platform: 'neutral', external: ['node:*'] })).outputFiles[0].text
  const options = script => convertV4MiniflareOptions({ workers: [{ name: 'realtime', modules: true, script,
    compatibilityDate: '2026-11-23', compatibilityFlags: ['nodejs_als'], d1Databases: { DB: 'realtime' },
    durableObjects: { ROOM_SYNC: { className: 'TestRoomSync', useSQLite: true } },
    bindings: { ALLOW_LOCAL_HTTP: 'true', ROOM_DAILY_CREATION_LIMIT: '5' } }] })
  const config = options(await bundle(source))
  signal.throwIfAborted()
  const mf = createMiniflare(Miniflare, config)
  local.Miniflare = () => mf.dispose()
  const { unstable_splitSqlQuery } = require('wrangler')
  const db = await mf.getD1Database('DB', 'realtime')
  const migrations = readdirSync(join(source, 'migrations')).filter(file => file.endsWith('.sql')).sort()
  for (const file of migrations) {
    signal.throwIfAborted()
    await db.batch(unstable_splitSqlQuery(readFileSync(join(source, 'migrations', file), 'utf8')).map(sql => db.prepare(sql)))
  }
  return { mf, db, migrations, switchWorker: async root => mf.setOptions(options(await bundle(root))) }
}

async function startProxy({ mf, db, migrations, switchWorker }, local, stop, assets = join(source, 'dist/client')) {
  const { signal } = stop
  const { WebSocket, WebSocketServer } = require('ws')
  const workerOrigin = (await mf.ready).origin
  signal.throwIfAborted()
  const requests = []
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
    '.webp': 'image/webp', '.png': 'image/png', '.woff2': 'font/woff2', '.ico': 'image/x-icon' }
  let origin
  let bodyHold
  const server = createServer(async (request, reply) => {
    try {
      const url = new URL(request.url, origin)
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/__sync/')) {
        const chunks = []
        for await (const chunk of request) chunks.push(chunk)
        const response = await mf.dispatchFetch(url.href, { method: request.method, headers: request.headers,
          ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) })
        requests.push({ path: url.pathname + url.search, method: request.method, status: response.status,
          meter: JSON.parse(response.headers.get('X-Test-Realtime') ?? 'null') })
        reply.statusCode = response.status
        for (const [key, value] of response.headers) if (key !== 'set-cookie') reply.setHeader(key, value)
        const cookies = response.headers.getSetCookie()
        if (cookies.length) reply.setHeader('Set-Cookie', cookies)
        const body = Buffer.from(await response.arrayBuffer())
        if (bodyHold && request.method === bodyHold.method && url.pathname === bodyHold.path && response.status === bodyHold.status) {
          // Let the browser observe the real status while JSON parsing is still pending.
          const { until } = bodyHold
          bodyHold = undefined
          reply.write(body.subarray(0, 1))
          await until
          reply.end(body.subarray(1))
        } else reply.end(body)
        return
      }
      let path = resolve(assets, '.' + decodeURIComponent(url.pathname))
      if (!path.startsWith(assets + sep) && path !== assets) { reply.writeHead(400).end(); return }
      if (!existsSync(path) || !statSync(path).isFile()) path = join(assets, 'index.html')
      reply.setHeader('Content-Type', types[extname(path)] ?? 'application/octet-stream')
      reply.setHeader('Cache-Control', 'no-store')
      reply.end(readFileSync(path))
    } catch (error) { reply.writeHead(500).end(String(error)) }
  })
  const wsServer = new WebSocketServer({ noServer: true, handleProtocols: () => 'splitparty.room.v1' })
  // HTTP closeAllConnections excludes upgraded sockets and incomplete WS handshakes.
  const sockets = new Set()
  const upstreams = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  local.proxy = () => new Promise((resolve, reject) => {
    server.close(error => error && error.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve())
    for (const socket of sockets) socket.destroy()
  })
  local.WebSocket = () => new Promise((resolve, reject) => {
    wsServer.close(error => error ? reject(error) : resolve())
    for (const upstream of upstreams) upstream.terminate()
    for (const client of wsServer.clients) client.terminate()
  })
  server.on('upgrade', (request, socket, head) => {
    const target = new URL(request.url, workerOrigin)
    target.protocol = target.protocol.replace('http', 'ws')
    const protocols = request.headers['sec-websocket-protocol']?.split(',').map(value => value.trim())
    const upstream = new WebSocket(target, protocols, { headers: {
      ...request.headers,
      host: target.host,
      // Translate only the valid loopback origin; an attacker Origin stays invalid.
      origin: request.headers.origin === origin ? workerOrigin : request.headers.origin,
    } })
    upstreams.add(upstream)
    upstream.once('close', () => upstreams.delete(upstream))
    let client
    const queued = []
    upstream.on('message', (data, binary) => {
      if (client?.readyState === 1) client.send(data, { binary })
      else queued.push({ data, binary })
    })
    upstream.on('upgrade', response => {
      requests.push({ path: request.url, method: 'GET', status: 101,
        meter: JSON.parse(response.headers['x-test-realtime'] ?? 'null') })
      wsServer.handleUpgrade(request, socket, head, accepted => {
        client = accepted
        client.on('message', (data, binary) => { if (upstream.readyState === 1) upstream.send(data, { binary }) })
        client.on('close', (code, reason) => {
          if (upstream.readyState === 1) upstream.close([1005,1006].includes(code) ? 1000 : code, reason.toString())
        })
        client.on('error', () => upstream.terminate())
        for (const item of queued) client.send(item.data, { binary: item.binary })
        queued.length = 0
      })
    })
    upstream.on('unexpected-response', (_request, response) => {
      requests.push({ path: request.url, method: 'GET', status: response.statusCode,
        meter: JSON.parse(response.headers['x-test-realtime'] ?? 'null') })
      response.resume()
      socket.end(`HTTP/1.1 ${response.statusCode} Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      upstream.terminate()
    })
    upstream.on('close', (code, reason) => {
      if (client?.readyState === 1) client.close([1005,1006].includes(code) ? 1000 : code, reason.toString())
      else if (!client) socket.destroy()
    })
    upstream.on('error', () => {
      if (client?.readyState === 1) client.close(1011, 'Local proxy error')
      else if (!client) socket.destroy()
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen({ port: 0, host: '127.0.0.1', signal }, () => {
      server.off('error', reject)
      resolve()
    })
  })
  origin = 'http://127.0.0.1:' + server.address().port
  return { mf, db, origin, workerOrigin, requests, signal, migrations: migrations.length,
    // A throw inside a WebSocket callback bypasses the runner's cleanup.
    parseFrame(payload) {
      if (payload === roomSyncPong) return roomSyncPong
      const invalid = new Error('Invalid room sync frame')
      let event
      try { event = JSON.parse(payload) } catch { return stop.abort(invalid) }
      if (!isRoomSyncEvent(event)) return stop.abort(invalid)
      return event
    },
    holdNextBody({ method, path, status }, until) {
      bodyHold = { method, path, status, until }
    },
    // Exercise a paired rollback without replacing the origin or D1.
    async switchVersion(root = source) {
      await switchWorker(root)
      assets = join(root, 'dist/client')
    },
    control: async (room, action) => (await mf.dispatchFetch(`${origin}/__sync/${room}/${action}`)).json(),
  }
}
