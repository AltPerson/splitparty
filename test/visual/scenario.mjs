// One disposable process per scenario. The parent owns deadlines, Chromium and final cleanup.
import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath, URL } from 'node:url'
import { runInThisContext } from 'node:vm'
import { financeHeaders } from './finance.mjs'
import { failureLocation, safeResult } from './results.mjs'
import { roomFixture } from './room-fixture.mjs'
import { prepareAllocationUpgrade } from '../identity/allocation-upgrade.mjs'

const source = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const visual = join(source, 'test/visual')
const cli = join(source, 'node_modules/wrangler/bin/wrangler.js')
const require = createRequire(import.meta.url)
const [file, state, dir] = process.argv.slice(2)
const name = file.split('.')[0]
const migrations = readdirSync(join(source, 'migrations')).filter(file => file.endsWith('.sql')).sort()
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false' }

async function prepareDatabase() {
  const config = join(state, 'wrangler.json')
  const assets = join(source, 'dist/client')
  const seeded = name === 'api-security-hardening' || name === 'api-allocation-upgrade'
  const fixture = JSON.parse(readFileSync(join(source, 'test/identity/wrangler.jsonc'), 'utf8'))
  writeFileSync(config, JSON.stringify({ ...fixture, main: join(source, seeded ? 'dist/worker/index.js' : 'test/identity/worker.ts'),
    assets: { directory: assets, not_found_handling: 'single-page-application', run_worker_first: ['/api/*', '/__*'] },
    vars: { ALLOW_LOCAL_HTTP: 'true', ROOM_DAILY_CREATION_LIMIT: '5' } }))
  if (name === 'api-allocation-upgrade') {
    // The visual parent owns the entire process group, including each migration.
    await prepareAllocationUpgrade(state, args => execFileSync(process.execPath, [cli, ...args], {
      cwd: source, env, encoding: 'utf8', windowsHide: true, timeout: process.platform === 'win32' ? 120_000 : 45_000,
    }))
  } else {
    execFileSync(process.execPath, [cli, 'd1', 'execute', 'DB', '--command', 'SELECT 1',
      '--config', config, '--local', '--persist-to', state], {cwd:source, env, stdio:'pipe'})
    const files = readdirSync(state, {recursive:true}).filter(file => file.endsWith('.sqlite') && !file.endsWith('metadata.sqlite'))
    assert.equal(files.length, 1, 'Expected a single disposable D1 file')
    const db = new DatabaseSync(join(state, files[0]))
    try {
      for (const migration of migrations) {
        db.exec(readFileSync(join(source, 'migrations', migration), 'utf8'))
        if (name === 'api-security-hardening' && migration.startsWith('0015_')) {
          db.exec(readFileSync(join(visual, 'security-legacy-names.sql'), 'utf8'))
          db.exec('UPDATE rooms SET created_at = unixepoch() - 100')
        }
      }
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    } finally { db.close() }
  }
  return config
}

async function startWorker(config) {
  // Port zero lets Wrangler bind atomically. Only this child's IPC can announce readiness.
  const worker = fork(cli, ['dev', '--config', config, '--local', '--ip', '127.0.0.1',
    '--port', '0', '--inspector-port', '0', '--persist-to', state],
    { cwd: source, env, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  const ready = Promise.withResolvers()
  worker.on('error', events.reject)
  worker.once('exit', () => events.reject(Error('Worker exited')))
  worker.on('message', message => {
    let info
    try { info = JSON.parse(message) } catch { return }
    if (info.event === 'DEV_SERVER_READY') ready.resolve(info)
  })
  const { ip, port } = await ready.promise
  assert.ok(ip === '127.0.0.1' && Number.isInteger(port) && port > 0)
  const origin = 'http://127.0.0.1:' + port
  const response = await globalThis.fetch(origin + '/api/health')
  assert.ok(response.ok)
  return origin
}

const events = Promise.withResolvers()
const endpoint = Promise.withResolvers()
// Keep the tree root alive for taskkill even when startup fails.
process.on('message', endpoint.resolve)
process.on('SIGINT', () => {})
process.on('unhandledRejection', error => {
  process.send({ unhandledRejection: true })
  events.reject(error)
})

let browser
async function execute() {
  const { chromium } = require(process.env.SPLITPARTY_PLAYWRIGHT_PACKAGE ?? 'playwright')
  const config = await prepareDatabase()
  process.send({ phase: 'readiness' })
  const [origin, address] = await Promise.all([startWorker(config), endpoint.promise])
  browser = await chromium.connect(address)
  const observed = new WeakSet()
  browser.on('context', context => {
    observed.add(context)
    context.on('weberror', event => {
      process.send({ pageError: true })
      events.reject(event.error())
    })
  })
  const page = await browser.newPage()
  assert.ok(observed.has(page.context()), 'Playwright must support browser context events')
  await page.goto(origin + '/')
  process.send({ phase: 'scenario' })
  return runScenario(page)
}

async function runScenario(page) {
  mkdirSync(dir)
  const decoder = join(dir, 'node_modules/jsqr/dist')
  if (name === 'api-invitation-qr' || name === 'api-profile-access') {
    mkdirSync(decoder, {recursive:true})
    copyFileSync(require.resolve('jsqr'), join(decoder, 'jsQR.js'))
  }
  process.chdir(dir)
  const body = readFileSync(join(visual, file), 'utf8').trimEnd().replace(/;$/, '')
  const run = runInThisContext('(' + body + '\n)', {filename:file})
  return safeResult(await run(page, financeHeaders, roomFixture))
}

try {
  const result = await Promise.race([execute(), events.promise])
  process.send({ phase: 'teardown', result })
} catch (error) {
  process.send({ phase: 'teardown', failure: failureLocation(error, file) ?? 'No local frame' })
}

let disconnectFailure
try {
  await browser?.close()
} catch {
  disconnectFailure = 'Browser disconnect failed'
}
// Node reports rejected disconnect listeners at the end of this turn, before the supervisor sees done.
await setImmediate()
process.send({ done: true, failure: disconnectFailure })
