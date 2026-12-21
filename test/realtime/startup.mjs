import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Server } from 'node:http'
import { once } from 'node:events'
import { channel } from 'node:diagnostics_channel'
import process from 'node:process'
import { test } from 'node:test'
import { runBrowser, observeBrowser } from './browser-runner.mjs'
import { require, runRealtime } from './runtime.mjs'

test('failed D1 startup disposes the runtime and preserves the error', async t => {
  const { Miniflare } = require('miniflare')
  const failure = new Error('injected startup failure')
  let cleanup
  t.mock.method(Miniflare.prototype, 'getD1Database', async function () {
    cleanup = () => this.dispose()
    await this.ready
    throw failure
  })
  const dispose = t.mock.method(Miniflare.prototype, 'dispose')
  try {
    await assert.rejects(runRealtime(assert.fail), error => /setup/.test(error.message) && error.cause === failure)
    assert.equal(dispose.mock.callCount(), 1)
    await dispose.mock.calls[0].result
  } finally {
    if (!dispose.mock.callCount()) await cleanup?.()
  }
})

function send(signal) {
  // Windows terminates the process outright for an OS SIGTERM.
  if (process.platform === 'win32') process.emit(signal)
  else process.kill(process.pid, signal)
}

for (const interruption of [false, true]) {
  test('stalled D1 setup releases workerd on ' + (interruption ? 'SIGTERM' : 'deadline'), async t => {
    const { Miniflare } = require('miniflare')
    let origin
    t.mock.method(Miniflare.prototype, 'getD1Database', async function () {
      origin = (await this.ready).origin
      if (interruption) send('SIGTERM')
      await new Promise(() => {})
    })
    const dispose = t.mock.method(Miniflare.prototype, 'dispose')
    await assert.rejects(runRealtime(assert.fail, { limits: { setup: 6000 } }),
      interruption ? /setup failed: Interrupted by SIGTERM/ : /setup failed: Deadline exceeded/)
    assert.equal(dispose.mock.callCount(), 1)
    await assertClosed(origin)
  })
}

async function assertClosed(origin) {
  assert.ok(origin)
  await assert.rejects(globalThis.fetch(origin), error => error.cause?.code === 'ECONNREFUSED')
}

test('stalled proxy readiness releases the bound port and Worker', async t => {
  const { Miniflare } = require('miniflare')
  const dispose = t.mock.method(Miniflare.prototype, 'dispose')
  const listen = Server.prototype.listen
  let origin
  t.mock.method(Server.prototype, 'listen', function (...args) {
    if (args[0]?.port === 0 && args[0].host === '127.0.0.1' && args[0].signal) {
      args[1] = () => { origin = 'http://127.0.0.1:' + this.address().port }
    }
    return listen.apply(this, args)
  })
  await assert.rejects(runRealtime(assert.fail, { limits: { readiness: 500 } }), /readiness failed: Deadline exceeded/)
  assert.equal(dispose.mock.callCount(), 1)
  await assertClosed(origin)
})

test('execution deadline stops a stalled scenario without a signal', async () => {
  let origin
  await assert.rejects(runRealtime(async runtime => {
    origin = runtime.origin
    await new Promise(() => {})
  }, { limits: { execution: 50 } }), /execution failed: Deadline exceeded/)
  await assertClosed(origin)
})

test('second context, existing pages and popups fail on JS errors without disclosing them', async () => {
  await assert.rejects(runBrowser(async (browser, runtime) => {
    const existing = await browser.newContext()
    const first = await existing.newPage()
    const checkExisting = observeBrowser(browser)
    const missing = await first.goto(runtime.origin + '/api/no-such-endpoint')
    assert.equal(missing.status(), 404)
    checkExisting()
    const second = await browser.newContext()
    const page = await second.newPage()
    const popup = page.waitForEvent('popup')
    await page.evaluate(() => globalThis.open('about:blank'))
    for (const tab of [first, page, await popup]) {
      const thrown = tab.waitForEvent('pageerror', { timeout: 3000 })
      await tab.evaluate(() => { globalThis.setTimeout(() => { throw new Error('private marker') }, 0) })
      await thrown
    }
    assert.throws(checkExisting, { message: 'Unexpected browser errors: 3' })
  }), { message: 'Realtime execution failed: Unexpected browser errors: 3' })
})

test('primary and browser close failures preserve both causes and release the runtime', async t => {
  const primary = new Error('context failure')
  const secondary = new Error('close failure')
  let dispose, origin
  await assert.rejects(runBrowser(async (browser, runtime) => {
    origin = runtime.origin
    dispose = t.mock.method(runtime.mf, 'dispose')
    const close = browser.close.bind(browser)
    t.mock.method(browser, 'close', async () => { await close(); throw secondary })
    t.mock.method(browser, 'newContext', async () => { throw primary })
    await browser.newContext()
  }), error => {
    assert.equal(error.cause.cause, primary)
    assert.equal(error.errors[1].cause, secondary)
    assert.match(error.errors[1].message, /teardown failed for browser/)
    return true
  })
  assert.equal(dispose.mock.callCount(), 1)
  await assert.rejects(globalThis.fetch(origin), error => error.cause?.code === 'ECONNREFUSED')
})

test('interrupt releases a held response and listener even when the scenario never settles', async t => {
  const hold = Promise.withResolvers()
  let response, origin, dispose, launched
  try {
    await assert.rejects(runBrowser(async (browser, runtime) => {
      launched = browser
      origin = runtime.origin
      dispose = t.mock.method(runtime.mf, 'dispose')
      runtime.holdNextBody({ method: 'POST', path: '/api/session', status: 201 }, hold.promise)
      response = await globalThis.fetch(origin + '/api/session', { method: 'POST', headers: { Origin: origin } })
      assert.equal(response.status, 201)
      send('SIGTERM')
      await hold.promise
    }), /execution failed: Interrupted by SIGTERM/)
    assert.equal(launched.isConnected(), false)
    assert.equal(dispose.mock.callCount(), 1)
    await assert.rejects(response.text())
    await assert.rejects(globalThis.fetch(origin), error => error.cause?.code === 'ECONNREFUSED')
  } finally {
    hold.resolve()
  }
})

test('stalled browser close forces owned Chromium to exit and preserves the primary error', async t => {
  let child
  const spawned = channel('child_process')
  const observe = ({ process }) => process.once('spawn', () => {
    if (process.spawnargs.includes('--remote-debugging-pipe')) child = process
  })
  spawned.subscribe(observe)
  t.after(() => spawned.unsubscribe(observe))
  const primary = new Error('injected primary')
  let client, origin, dispose, disconnected
  await assert.rejects(runBrowser(async (browser, runtime) => {
    client = browser
    disconnected = once(browser, 'disconnected')
    origin = runtime.origin
    dispose = t.mock.method(runtime.mf, 'dispose')
    t.mock.method(browser, 'close', () => new Promise(() => {}))
    throw primary
  }, { limits: { teardown: 1000 } }), error => {
    assert.equal(error.cause.cause, primary)
    assert.match(error.errors[1].message, /teardown failed for browser: Deadline exceeded/)
    return true
  })
  assert.ok(child.exitCode !== null || child.signalCode !== null)
  await disconnected
  assert.equal(client.isConnected(), false)
  assert.equal(dispose.mock.callCount(), 1)
  await assertClosed(origin)
})

test('invalid room frames fail through normal teardown', async () => {
  for (const payload of ['{private', '{"type":"unexpected"}']) {
    await assert.rejects(runRealtime(async runtime => {
      runtime.parseFrame(payload)
      await new Promise(() => {})
    }), /execution failed: Invalid room sync frame/)
  }
})

for (const name of ['SIGINT', 'SIGHUP']) {
  test(name + ' stops a standalone execution and releases the proxy', async () => {
    let origin
    await assert.rejects(runRealtime(async runtime => {
      origin = runtime.origin
      send(name)
      await new Promise(() => {})
    }), new RegExp('execution failed: Interrupted by ' + name))
    await assertClosed(origin)
  })
}

test('stalled Miniflare shutdown cannot retain workerd', async t => {
  // Forced shutdown closes the listener before Miniflare can remove its temporary D1.
  const storage = await mkdtemp(join(tmpdir(), 'splitparty-stalled-'))
  const variable = process.platform === 'win32' ? 'TEMP' : 'TMPDIR'
  const previous = process.env[variable]
  process.env[variable] = storage
  t.after(async () => {
    if (previous === undefined) delete process.env[variable]
    else process.env[variable] = previous
    await rm(storage, { recursive: true, maxRetries: 3 })
  })

  const listeners = new Set()
  const listening = channel('tracing:net.server.listen:asyncStart')
  const observe = ({ server }) => listeners.add(server)
  listening.subscribe(observe)
  t.after(() => listening.unsubscribe(observe))
  let dispose, worker, origin
  const release = Promise.withResolvers()
  try {
    await assert.rejects(runRealtime(async runtime => {
      origin = runtime.origin
      worker = runtime.workerOrigin
      const close = runtime.mf.dispose.bind(runtime.mf)
      dispose = t.mock.method(runtime.mf, 'dispose', async () => {
        await release.promise
        await close()
      })
    }, { limits: { teardown: 500 } }), /teardown failed for Miniflare: Deadline exceeded/)
    assert.equal(dispose.mock.callCount(), 1)
    assert.ok(listeners.size >= 2)
    assert.ok([...listeners].every(server => !server.listening))
    await assertClosed(worker)
    await assertClosed(origin)
  } finally {
    release.resolve()
    // Our injected stall resumes after the fallback already closed the loopback listener.
    await dispose?.mock.calls[0]?.result.catch(error => assert.equal(error.code, 'ERR_SERVER_NOT_RUNNING'))
  }
})
