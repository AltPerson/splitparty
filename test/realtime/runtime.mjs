// Real local workerd/D1/SQLite Durable Objects. The loopback proxy is test infrastructure.
import { expenseCreateProtocol, financialProtocol, financialProtocolHeader } from '../../domain/financial-protocol.ts'
import process from 'node:process'
import { createRequire } from 'node:module'
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs'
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
export async function closeResources(resources, primary) {
  const results = await Promise.allSettled(Object.entries(resources).map(async ([name, close]) => {
    let timer
    try {
      await Promise.race([close(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${name} close timed out`)), 5000)
      })])
    } finally {
      clearTimeout(timer)
    }
  }))
  const errors = results.filter(result => result.status === 'rejected').map(result => result.reason)
  if (primary) errors.unshift(primary)
  if (errors.length === 1) throw errors[0]
  if (errors.length) throw new AggregateError(errors, 'Realtime cleanup failed', { cause: errors[0] })
}

export async function startRuntime(assets = join(source, 'dist/client'), signal) {
  const { Miniflare, convertV4MiniflareOptions } = require('miniflare')
  const { build } = require('esbuild')
  const bundle = async root => (await build({ entryPoints: [join(root, 'test/realtime/worker.ts')], bundle: true,
    write: false, format: 'esm', platform: 'neutral', external: ['node:*'] })).outputFiles[0].text
  const options = script => convertV4MiniflareOptions({ workers: [{ name: 'realtime', modules: true, script,
    compatibilityDate: '2026-11-23', compatibilityFlags: ['nodejs_als'], d1Databases: { DB: 'realtime' },
    durableObjects: { ROOM_SYNC: { className: 'TestRoomSync', useSQLite: true } },
    bindings: { ALLOW_LOCAL_HTTP: 'true', ROOM_DAILY_CREATION_LIMIT: '5' } }] })
  const config = options(await bundle(source))
  signal?.throwIfAborted()
  // Miniflare's own signal hooks synchronously exit the process. When the runner
  // owns interruption, keep the exit hook and detach only listeners installed
  // by this synchronous constructor, never other callers' handlers.
  const signals = signal ? ['SIGINT', 'SIGTERM', 'SIGHUP'] : []
  const previous = signals.map(name => process.listeners(name))
  const mf = new Miniflare(config)
  for (const [index, name] of signals.entries()) {
    for (const listener of process.listeners(name)) {
      if (!previous[index].includes(listener)) process.off(name, listener)
    }
  }
  try {
    return await startProxy(mf, assets, signal, async root => mf.setOptions(options(await bundle(root))))
  } catch (error) {
    await closeResources({ Miniflare: () => mf.dispose() }, error)
  }
}

async function startProxy(mf, assets, signal, switchWorker) {
  const { unstable_splitSqlQuery } = require('wrangler')
  const { WebSocket, WebSocketServer } = require('ws')
  // A pending D1 call may never settle. Do not wait for another migration to notice interruption.
  async function startup(task) {
    if (!signal) return task
    const interrupted = Promise.withResolvers()
    const abort = () => interrupted.reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    try { return await Promise.race([task, interrupted.promise]) }
    finally { signal.removeEventListener('abort', abort) }
  }
  const db = await startup(mf.getD1Database('DB', 'realtime'))
  const migrations = readdirSync(join(source, 'migrations')).filter(file => file.endsWith('.sql')).sort()
  for (const file of migrations) {
    signal?.throwIfAborted()
    await startup(db.batch(unstable_splitSqlQuery(readFileSync(join(source, 'migrations', file), 'utf8')).map(sql => db.prepare(sql))))
  }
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
  const workerOrigin = (await startup(mf.ready)).origin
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
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  origin = 'http://127.0.0.1:' + server.address().port
  return { mf, db, origin, workerOrigin, requests, migrations: migrations.length,
    holdNextBody({ method, path, status }, until) {
      bodyHold = { method, path, status, until }
    },
    // Exercise a paired rollback without replacing the origin or D1.
    async switchVersion(root = source) {
      await switchWorker(root)
      assets = join(root, 'dist/client')
    },
    control: async (room, action) => (await mf.dispatchFetch(`${origin}/__sync/${room}/${action}`)).json(),
    close: () => closeResources({
      proxy: () => new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        for (const socket of sockets) socket.destroy()
      }),
      WebSocket: () => new Promise((resolve, reject) => {
        wsServer.close(error => error ? reject(error) : resolve())
        for (const upstream of upstreams) upstream.terminate()
        for (const client of wsServer.clients) client.terminate()
      }),
      Miniflare: () => mf.dispose(),
    }) }
}
