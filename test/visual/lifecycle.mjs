import assert from 'node:assert/strict'
import { execFileSync, fork } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { URL } from 'node:url'

const windows = process.platform === 'win32'
const require = createRequire(import.meta.url)
const phaseLimits = { setup: 180_000, readiness: 90_000, scenario: 300_000, teardown: 5_000 }
const cleanupLimit = 25_000

async function stopTree(child, closed, deadline) {
  if (!child.pid) return
  if (windows) {
    // Keep the root alive until /T has enumerated its descendants.
    assert.ok(child.exitCode === null && child.signalCode === null, 'Cannot verify a vanished Windows tree')
    execFileSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, stdio: 'pipe', timeout: 5000 })
    await closed
    return
  }
  try {
    process.kill(-child.pid, 'SIGKILL')
    await closed
    // The group can outlive its leader. Do not release D1 until the group is gone.
    while (performance.now() < deadline) {
      process.kill(-child.pid, 0)
      await delay(25)
    }
    throw Error('Worker group still present')
  } catch (error) {
    if (error.code !== 'ESRCH') throw error
  }
}

async function launchBrowser() {
  const { chromium } = require(process.env.SPLITPARTY_PLAYWRIGHT_PACKAGE ?? 'playwright')
  return chromium.launchServer({
    host: '127.0.0.1', timeout: 15000, args: ['--lang=uk-UA'],
    handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
    headless: process.env.SPLITPARTY_HEADED !== '1',
    ...(process.env.SPLITPARTY_BROWSER_CHANNEL && { channel: process.env.SPLITPARTY_BROWSER_CHANNEL }),
    ...(process.env.SPLITPARTY_BROWSER_EXECUTABLE && { executablePath: process.env.SPLITPARTY_BROWSER_EXECUTABLE }),
  })
}

// A graceful disconnect may hang. Reserve a separate budget for forced cleanup.
// Never start deleting state after an unconfirmed stop or a cleanup timeout.
async function cleanup({ child, closed, browser, state }) {
  const deadline = performance.now() + cleanupLimit
  const stopped = await Promise.allSettled([
    child && stopTree(child, closed, deadline),
    browser?.then(server => server.kill(), () => {}),
  ])
  assert.ok(stopped.every(result => result.status === 'fulfilled'))
  assert.ok(performance.now() < deadline)
  if (state) {
    assert.equal(dirname(resolve(state)), resolve(tmpdir()))
    assert.ok(basename(state).startsWith('splitparty-visual-state-'))
    await rm(state, { recursive: true, force: true, maxRetries: 5, retryDelay: 160 })
  }
}

export async function supervise(file, dir, signal, limits = {}) {
  const report = { file, status: 'PASS', pageErrors: 0, unhandledRejections: 0, timings: {} }
  const finished = Promise.withResolvers()
  const resources = {}
  let phase = 'setup'
  let started = performance.now()
  let timer

  function fail(reason) {
    if (report.status === 'PASS') {
      report.status = 'FAIL'
      report.phase = phase
      report.failure = reason
    } else if (phase === 'teardown') report.cleanupFailure ??= reason
  }

  function finishPhase() {
    globalThis.clearTimeout(timer)
    report.timings[phase] = Math.round(performance.now() - started)
  }

  function begin(next) {
    if (next !== phase) finishPhase()
    phase = next
    started = performance.now()
    timer = globalThis.setTimeout(() => finished.reject('Phase timed out'), limits[phase] ?? phaseLimits[phase])
  }

  function receive(message) {
    if (message.pageError) report.pageErrors++
    if (message.unhandledRejection) report.unhandledRejections++
    if (message.failure) fail(message.failure)
    if (message.phase) begin(message.phase)
    if (message.phase === 'readiness') {
      const launch = performance.now()
      resources.browser = launchBrowser()
      resources.browser.then(server => {
        report.browserLaunchMs = Math.round(performance.now() - launch)
        if (resources.child.connected) resources.child.send(server.wsEndpoint())
      }).catch(() => finished.reject('Browser launch failed'))
    }
    if (message.result !== undefined) report.result = message.result
    if (message.done) finished.resolve()
  }

  const interrupt = () => finished.reject('Interrupted')
  signal.addEventListener('abort', interrupt)
  begin('setup')
  try {
    resources.state = mkdtempSync(join(tmpdir(), 'splitparty-visual-state-'))
    const child = fork(new URL('./scenario.mjs', import.meta.url), [file, resources.state, dir], {
      detached: !windows, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    })
    resources.child = child
    resources.closed = new Promise(resolve => child.once('close', resolve))
    child.on('error', () => finished.reject('Scenario process error'))
    child.once('exit', () => finished.reject('Unexpected scenario exit'))
    child.on('message', receive)
    await finished.promise
  } catch (reason) {
    fail(typeof reason === 'string' ? reason : 'Scenario startup failed')
  }
  resources.child?.off('message', receive)
  signal.removeEventListener('abort', interrupt)
  if (phase !== 'teardown') begin('teardown')
  globalThis.clearTimeout(timer)

  let pendingState
  try {
    const timeout = new Promise((_, reject) => {
      timer = globalThis.setTimeout(() => reject(Error('Cleanup timed out')), cleanupLimit)
    })
    await Promise.race([cleanup(resources), timeout])
  } catch {
    fail('Process or D1 cleanup failed')
    pendingState = resources.state
    resources.child?.unref()
    resources.child?.channel?.unref()
  }
  finishPhase()
  if (signal.aborted && report.failure !== 'Interrupted') fail('Interrupted')
  if (report.status === 'PASS' && (report.pageErrors || report.unhandledRejections)) fail('Late error')
  return { report, pendingState }
}
