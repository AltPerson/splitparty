// Local negative cases use real Wrangler children with isolated persistence.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { phase, withCleanup, wrangler } from './runner.mjs'

test('retains the execution fault when teardown also fails', async () => {
  const original = Error('original')
  const cleanup = Error('cleanup')
  await assert.rejects(withCleanup(async () => { throw original }, async () => { throw cleanup }), error => {
    assert.deepEqual(error.errors, [original, cleanup])
    return true
  })
})

test('timeout and interruption identify the phase and always run teardown', async () => {
  for (const abort of [false, true]) {
    const controller = new globalThis.AbortController()
    let stops = 0
    const pending = withCleanup(() => phase('readiness', abort ? 5000 : 1,
      () => new Promise(() => {}), controller.signal), async () => { stops++ })
    if (abort) controller.abort(Error('interrupted'))
    await assert.rejects(pending, error => {
      assert.match(error.message, /readiness/)
      assert.equal(error.cause.message, abort ? 'interrupted' : 'deadline exceeded')
      return true
    })
    assert.equal(stops, 1)
  }
})

async function withWorker(port, run) {
  const state = await mkdtemp(join(tmpdir(), 'splitparty-check-owner-'))
  const worker = wrangler(['dev', '--config', 'test/identity/wrangler.jsonc', '--local',
    '--persist-to', state, '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', '0'], { port })
  return withCleanup(async () => {
    await phase('readiness', 90_000, worker.wait)
    worker.assertRunning()
    await run()
  }, async () => {
    await phase('stop', 10_000, worker.stop)
    await rm(state, { recursive: true, force: true })
  })
}

async function expectOccupied(port) {
  await assert.rejects(withWorker(port, () => assert.fail('Second Worker took a foreign port')), error => {
    assert.match(error.cause?.message ?? '', /exited before binding|unexpected port/)
    return true
  })
}

test('a foreign listener receives no requests and a second runner cannot replace the first', async () => {
  let requests = 0
  const foreign = createServer((_, response) => { requests++; response.end('[]') })
  await new Promise((resolve, reject) => {
    foreign.once('error', reject)
    foreign.listen(0, '127.0.0.1', resolve)
  })
  const { port } = foreign.address()
  try {
    await expectOccupied(port)
    assert.equal(requests, 0)
  } finally {
    await new Promise(resolve => foreign.close(resolve))
  }
  await withWorker(port, async () => {
    await expectOccupied(port)
    const health = await globalThis.fetch('http://127.0.0.1:' + port + '/api/health')
    assert.equal(health.status, 200)
    await health.arrayBuffer()
  })
})
