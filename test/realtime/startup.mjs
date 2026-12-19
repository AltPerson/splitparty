import assert from 'node:assert/strict'
import { test } from 'node:test'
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
