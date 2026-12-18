// Local browser acceptance. Run npm run build first, then node test/visual/run.mjs [scenario ...].
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import console from 'node:console'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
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
const { chromium } = require(process.env.SPLITPARTY_PLAYWRIGHT_PACKAGE ?? 'playwright')
const output = mkdtempSync(join(tmpdir(), 'splitparty-visual-'))
const requested = new Set(process.argv.slice(2))
const all = readdirSync(visual).filter(file => file.endsWith('.playwright.js')).sort()
const scenarios = all.filter(file => !requested.size || requested.has(file.split('.')[0]))
assert.ok(scenarios.length && (!requested.size || scenarios.length === requested.size), 'Unknown scenario name')
const migrations = readdirSync(join(source, 'migrations')).filter(file => file.endsWith('.sql')).sort()
const env = { ...process.env, WRANGLER_SEND_METRICS: 'false' }
const scenarioTimeout = new Error('Scenario exceeded five minutes')
const results = []
const deferredCleanup = new Set()

function cleanState(state) {
  assert.equal(dirname(resolve(state)), resolve(tmpdir()))
  assert.ok(basename(state).startsWith('splitparty-visual-state-'))
  try {
    rmSync(state, {recursive:true, force:true, maxRetries:5, retryDelay:160})
    deferredCleanup.delete(state)
  } catch (error) {
    if (!['EBUSY','EPERM','ENOTEMPTY'].includes(error.code)) throw error
    deferredCleanup.add(state)
  }
}

function stopWindowsWorker(pid) {
  try {
    execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {windowsHide:true, stdio:'pipe'})
  } catch (error) {
    // The OS can finish the child before Node receives its exit notification.
    if (error.status === 128) {
      try { process.kill(pid, 0) }
      catch (probeError) { if (probeError.code === 'ESRCH') return }
    }
    throw new Error(`Windows Worker cleanup failed (${error.status ?? error.code ?? 'unknown'}): ${error.message}`, { cause:error })
  }
}

async function availablePort() {
  const net = createServer()
  await new Promise(resolve => net.listen(0, '127.0.0.1', resolve))
  const {port} = net.address()
  await new Promise(resolve => net.close(resolve))
  return port
}

async function test(file, state, report) {
  const name = file.split('.')[0]
  const config = join(state, 'wrangler.json')
  const assets = join(source, 'dist/client')
  const seeded = name === 'api-security-hardening' || name === 'api-allocation-upgrade'
  const fixture = JSON.parse(readFileSync(join(source, 'test/identity/wrangler.jsonc'), 'utf8'))
  writeFileSync(config, JSON.stringify({ ...fixture, main: join(source, seeded ? 'dist/worker/index.js' : 'test/identity/worker.ts'),
    assets: { directory: assets, not_found_handling: 'single-page-application', run_worker_first: ['/api/*', '/__*'] },
    vars: { ALLOW_LOCAL_HTTP: 'true', ROOM_DAILY_CREATION_LIMIT: '5' } }))
  if (name === 'api-allocation-upgrade') prepareAllocationUpgrade(state)
  else {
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
  const port = await availablePort()
  const origin = 'http://127.0.0.1:' + port
  const worker = spawn(process.execPath, [cli, 'dev', '--config', config, '--local', '--ip', '127.0.0.1',
    '--port', String(port), '--inspector-port', '0', '--persist-to', state], {cwd:source, env, windowsHide:true, stdio:'ignore'})
  let browser
  const events = Promise.withResolvers()
  const onUnhandled = error => {
    report.unhandledRejections++
    events.reject(error)
  }
  try {
    report.phase = 'readiness'
    let ready = false
    for (let i = 0; i < 120 && worker.exitCode === null; i++) {
      if (await globalThis.fetch(origin + '/api/health').then(response => response.ok).catch(() => false)) { ready = true; break }
      await delay(250)
    }
    assert.ok(ready, 'Disposable Worker did not become ready')
    report.phase = 'browser launch'
    browser = await chromium.launch({args:['--lang=uk-UA'], headless: process.env.SPLITPARTY_HEADED !== '1',
      ...(process.env.SPLITPARTY_BROWSER_CHANNEL && {channel:process.env.SPLITPARTY_BROWSER_CHANNEL}),
      ...(process.env.SPLITPARTY_BROWSER_EXECUTABLE && {executablePath:process.env.SPLITPARTY_BROWSER_EXECUTABLE})})
    // Subscribe before even the initial page. Context web errors include popups
    // and pages that a scenario closes before it returns.
    const observed = new WeakSet()
    browser.on('context', context => {
      observed.add(context)
      context.on('weberror', event => {
        report.pageErrors++
        events.reject(event.error())
      })
    })
    process.on('unhandledRejection', onUnhandled)
    const page = await Promise.race([browser.newPage(), events.promise])
    if (!observed.has(page.context())) {
      report.phase = 'unsupported Playwright context events'
      throw Error(report.phase)
    }
    report.phase = 'navigation'
    await Promise.race([page.goto(origin + (name.startsWith('api-') ? '/' : '/#preview')), events.promise])
    report.phase = 'scenario'
    const value = await runScenario(page, file, events.promise)
    report.phase = 'teardown'
    return value
  } finally {
    process.chdir(source)
    try { await browser?.close() } finally {
      process.off('unhandledRejection', onUnhandled)
      if (worker.exitCode === null && worker.pid) {
        if (process.platform === 'win32') stopWindowsWorker(worker.pid)
        else worker.kill('SIGTERM')
      }
    }
  }
}

async function runScenario(page, file, eventFailure) {
  const name = file.split('.')[0]
  const dir = join(output, name)
  mkdirSync(dir)
  const decoder = join(dir, 'node_modules/jsqr/dist')
  if (name === 'api-invitation-qr' || name === 'api-profile-access') {
    mkdirSync(decoder, {recursive:true})
    copyFileSync(require.resolve('jsqr'), join(decoder, 'jsQR.js'))
  }
  process.chdir(dir)
  const body = readFileSync(join(visual, file), 'utf8').trimEnd().replace(/;$/, '')
  const run = runInThisContext('(' + body + '\n)', {filename:file})
  let timer
  try {
    const timeout = new Promise((_, reject) => {
      timer = globalThis.setTimeout(() => reject(scenarioTimeout), 300000)
    })
    return await Promise.race([run(page, financeHeaders, roomFixture), eventFailure, timeout])
  } finally { globalThis.clearTimeout(timer) }
}

console.log('Local visual results:', output)
for (const file of scenarios) {
  const started = Date.now()
  const report = { file, status: 'PASS', phase: 'setup', pageErrors: 0, unhandledRejections: 0 }
  try {
    const state = mkdtempSync(join(tmpdir(), 'splitparty-visual-state-'))
    try { report.result = safeResult(await test(file, state, report)) } finally {
      cleanState(state)
    }
  } catch (error) {
    report.status = 'FAIL'
    report.failure = error === scenarioTimeout ? scenarioTimeout.message : failureLocation(error, file) ?? 'No local frame'
  }
  // Events can still arrive while closing the browser after a successful return.
  if (report.pageErrors || report.unhandledRejections) report.status = 'FAIL'
  if (report.status === 'FAIL') process.exitCode = 1
  else delete report.phase
  const name = file.split('.')[0]
  const dir = join(output, name)
  report.artifacts = existsSync(dir)
    ? readdirSync(dir).filter(path => /^[\w-]+\.png$/.test(path)).sort().map(path => name + '/' + path)
    : []
  report.ms = Date.now() - started
  results.push(report)
  writeFileSync(join(output, 'results.json'), JSON.stringify(results, null, 2))
  console.log(report.status, file)
}
// Worker descendants and antivirus may briefly hold Windows cache files after process exit.
for (const state of [...deferredCleanup]) cleanState(state)
if (deferredCleanup.size) {
  writeFileSync(join(output, 'cleanup-pending.json'), JSON.stringify([...deferredCleanup], null, 2))
  console.warn('Locked temporary directories are listed in cleanup-pending.json')
}
