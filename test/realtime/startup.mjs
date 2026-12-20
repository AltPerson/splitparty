import assert from 'node:assert/strict'
import process from 'node:process'
import { test } from 'node:test'
import { runBrowser, observeBrowser } from './browser-runner.mjs'
import { require, startRuntime } from './runtime.mjs'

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
    await assert.rejects(startRuntime(), error => error === failure)
    assert.equal(dispose.mock.callCount(), 1)
    await dispose.mock.calls[0].result
  } finally {
    if (!dispose.mock.callCount()) await cleanup?.()
  }
})

test('interrupt disposes a partial runtime even while D1 startup is stalled', { timeout: 15000 }, async t => {
  const { Miniflare } = require('miniflare')
  const stop = new globalThis.AbortController()
  t.mock.method(Miniflare.prototype, 'getD1Database', async function () {
    await this.ready
    stop.abort()
    await new Promise(() => {})
  })
  const dispose = t.mock.method(Miniflare.prototype, 'dispose')
  await assert.rejects(startRuntime(undefined, stop.signal), error => error === stop.signal.reason)
  assert.equal(dispose.mock.callCount(), 1)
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
  }), { message: 'Unexpected browser errors: 3' })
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
    assert.equal(error.cause, primary)
    assert.deepEqual(error.errors, [primary, secondary])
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
      // Windows kills the process outright for an OS SIGTERM.
      if (process.platform === 'win32') process.emit('SIGTERM')
      else process.kill(process.pid, 'SIGTERM')
      await hold.promise
    }), /Realtime scenario interrupted/)
    assert.equal(launched.isConnected(), false)
    assert.equal(dispose.mock.callCount(), 1)
    await assert.rejects(response.text())
    await assert.rejects(globalThis.fetch(origin), error => error.cause?.code === 'ECONNREFUSED')
  } finally {
    hold.resolve()
  }
})
