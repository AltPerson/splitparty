// Use the normal build. Exercise the actual Playwright listeners, not just the parser.
import assert from 'node:assert/strict'
import process from 'node:process'
import { test } from 'node:test'
import { require } from './runtime.mjs'

const { chromium } = require(process.env.SPLITPARTY_PLAYWRIGHT_PACKAGE ?? 'playwright-core')
const { Miniflare } = require('miniflare')
const { WebSocketServer } = require('ws')

for (const runner of ['browser', 'activity', 'draft-roster']) {
  for (const [kind, payload] of [['malformed', '{malformed'], ['unexpected', '{"type":"unexpected"}']]) {
    test(runner + ' rejects ' + kind + ' frames and releases its resources', async t => {
      const launch = t.mock.method(chromium, 'launch')
      const dispose = t.mock.method(Miniflare.prototype, 'dispose')
      const upgrade = WebSocketServer.prototype.handleUpgrade
      let origin
      t.mock.method(WebSocketServer.prototype, 'handleUpgrade', function (request, socket, head, accept) {
        return upgrade.call(this, request, socket, head, client => {
          // Send the bad frame before the proxy forwards the real ready message.
          if (!origin) {
            origin = request.headers.origin
            client.send(payload)
          }
          accept(client)
        })
      })

      // Import each entry point afresh for both cases.
      await assert.rejects(import('./' + runner + '.mjs?' + kind), {
        message: 'Realtime execution failed: Invalid room sync frame',
      })
      assert.ok(origin)
      const browser = await launch.mock.calls[0].result
      assert.equal(browser.isConnected(), false)
      assert.equal(dispose.mock.callCount(), 1)
      await assert.rejects(globalThis.fetch(origin), error => error.cause?.code === 'ECONNREFUSED')
    })
  }
}
