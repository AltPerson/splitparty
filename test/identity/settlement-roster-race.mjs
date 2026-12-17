// Node 22.13–22.17 needs --experimental-strip-types for the shared protocol import.
// Hold the production finalizer after authorization, just before it reads the selection.
import assert from 'node:assert/strict'
import console from 'node:console'
import { randomUUID } from 'node:crypto'
import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import process from 'node:process'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath, URL } from 'node:url'
import { build } from 'esbuild'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'
import { expenseCreateProtocol, financialProtocol, financialProtocolHeader } from '../../domain/financial-protocol.ts'

const source = fileURLToPath(new URL('../..', import.meta.url))
const entry = `
import worker from './worker/index'

const hold = { arrived: false, released: false }
export default {
  async fetch(request, env, ctx) {
    if (new URL(request.url).pathname === '/__review/hold') {
      if (request.method === 'POST') hold.released = true
      return Response.json(hold)
    }
    if (!request.headers.has('X-Review-Hold')) return worker.fetch(request, env, ctx)

    // An earlier auth batch or a later INSERT must never satisfy the selection barrier.
    let selection
    const db = new Proxy(env.DB, {
      get(target, property) {
        if (property === 'prepare') return sql => {
          const statement = target.prepare(sql)
          if (!sql.includes('FROM expenses') || !sql.includes('json_each')) return statement
          return { bind(...values) {
            selection = statement.bind(...values)
            return selection
          } }
        }
        if (property === 'batch') return async statements => {
          const index = selection ? statements.indexOf(selection) : -1
          if (index < 0) return target.batch(statements)
          hold.arrived = true
          const deadline = Date.now() + 5000
          while (!hold.released && Date.now() < deadline) await scheduler.wait(5)
          if (!hold.released) throw new Error('Selection barrier timed out')
          const results = await target.batch(statements)
          hold.selectedRows = results[index].results.length
          return results
        }
        const value = Reflect.get(target, property, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    return worker.fetch(request, { ...env, DB: db }, ctx)
  },
}
`
const bundle = await build({
  stdin: { contents: entry, resolveDir: source, sourcefile: 'independent-settlement-hold.ts' },
  bundle: true, format: 'esm', platform: 'neutral', write: false,
})
const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{
  name: 'review', modules: true, script: bundle.outputFiles[0].text, compatibilityDate: '2026-11-23',
  d1Databases: { DB: 'review-race' }, bindings: { ALLOW_LOCAL_HTTP: 'true', ROOM_DAILY_CREATION_LIMIT: '5' },
}] }))
const origin = 'http://127.0.0.1'
let cookie

async function call(path, method = 'GET', data, headers = {}) {
  const response = await mf.dispatchFetch(origin + path, {
    method, body: JSON.stringify(data),
    headers: { Origin: origin, 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }), ...headers },
  })
  if (path === '/api/session') cookie = response.headers.get('Set-Cookie')?.split(';')[0]
  return { status: response.status, body: await response.json() }
}

function intent(guestId, room) {
  return {
    'X-Expected-Guest-Id': guestId,
    'X-Membership-Version': String(room.membershipVersion),
    'X-Roster-Version': String(room.rosterVersion),
  }
}

try {
  const db = await mf.getD1Database('DB', 'review')
  const migrations = readdirSync(source + '/migrations').filter(file => file.endsWith('.sql')).sort()
  for (const file of migrations) {
    const sql = unstable_splitSqlQuery(readFileSync(source + '/migrations/' + file, 'utf8'))
    await db.batch(sql.map(statement => db.prepare(statement)))
  }

  const guest = await call('/api/session', 'POST')
  assert.equal(guest.status, 201)
  const created = await call('/api/rooms', 'POST', { name: 'Controlled pre-selection race', displayName: 'Owner' })
  assert.equal(created.status, 201)
  const { room } = created.body
  const path = '/api/rooms/' + room.id
  const details = await call(path)
  assert.equal(details.status, 200)
  const initial = intent(guest.body.guestId, details.body.room)
  const made = await call(path + '/expenses', 'POST', {
    description: 'Existing selected input', amount: 101, payerId: room.participantId, consumerIds: [room.participantId],
  }, { ...initial, [financialProtocolHeader]: expenseCreateProtocol, 'Idempotency-Key': randomUUID() })
  assert.equal(made.status, 201, 'Setup expense: ' + (made.body.error?.code ?? made.status))
  const { id, revision } = made.body.expense
  assert.equal(revision, 1)

  const settlements = path + '/settlements'
  const confirmation = { selection: [{ expenseId: id, expectedRevision: revision }], confirmed: true }
  const finalizeWith = (headers, data = confirmation) => call(settlements, 'POST', data, {
    [financialProtocolHeader]: financialProtocol, ...headers,
  })
  const finalize = finalizeWith({ ...initial, 'X-Review-Hold': '1' })
  void finalize.catch(() => {})
  const hold = '/__review/hold'
  let before, after, barrier
  try {
    const deadline = Date.now() + 5000
    do {
      barrier = await call(hold)
      if (barrier.body.arrived) break
      await sleep(5)
    } while (Date.now() < deadline)
    assert.deepEqual(barrier.body, { arrived: true, released: false }, 'Finalizer reached the selection read')
    const roster = () => db.prepare('SELECT roster_version FROM rooms WHERE id=?').bind(room.id).first()
    before = await roster()
    assert.equal(before.roster_version, details.body.room.rosterVersion)
    const add = await call(path + '/participants', 'POST', { displayName: 'Concurrent profile' })
    assert.equal(add.status, 201)
    after = await roster()
    assert.ok(after.roster_version > before.roster_version)
  } finally {
    await call(hold, 'POST')
  }

  const actual = await finalize
  const expected = { status: 409, code: 'membership_changed' }
  assert.equal(actual.status, expected.status)
  assert.deepEqual(actual.body, { error: { code: expected.code } })
  // The guarded insert can also return membership_changed. Prove the earlier read rejected the stale roster.
  const { selectedRows } = (await call(hold)).body
  assert.equal(selectedRows, 0, 'Stale selection must return no rows')
  const selectedStillPresent = await db.prepare('SELECT count(*) n FROM expenses WHERE id=? AND deleted_at IS NULL AND settlement_round_id IS NULL')
    .bind(id).first('n')
  assert.equal(selectedStillPresent, 1)
  const roundCount = () => db.prepare('SELECT count(*) n FROM settlement_rounds WHERE room_id=?').bind(room.id).first('n')
  const rounds = await roundCount()
  assert.equal(rounds, 0)

  const refreshed = await call(path)
  assert.equal(refreshed.status, 200)
  assert.equal(refreshed.body.room.rosterVersion, after.roster_version)
  const current = intent(guest.body.guestId, refreshed.body.room)
  const pending = await call(settlements + '/pending', 'GET', undefined, {
    [financialProtocolHeader]: financialProtocol, ...current,
  })
  assert.equal(pending.status, 200)
  assert.deepEqual(pending.body.expenses.map(expense => expense.id), [id])
  const unknown = await finalizeWith(current, {
    selection: [{ expenseId: '00000000-0000-4000-8000-999999999999', expectedRevision: 1 }], confirmed: true,
  })
  assert.equal(unknown.status, 404)
  assert.deepEqual(unknown.body, { error: { code: 'settlement_expense_not_found' } })
  const retry = await finalizeWith(current)
  assert.equal(retry.status, 201)
  const finalRounds = await roundCount()
  assert.equal(finalRounds, 1)

  const result = {
    scope: 'Disposable local workerd + D1', migrations: migrations.length,
    setup: made.status, barrier: barrier.body, before, after, selectedRows, actual,
    selectedStillPresent, rounds, unknown, retry: retry.status, finalRounds,
    repro: 'Add a free profile while finalization is held before the D1 selection read',
    expected,
    checks: ['stale roster rejected', 'one selected expense still pending', 'unknown selection rejected', 'one refreshed final'],
  }
  const report = JSON.stringify(result, null, 2)
  if (process.argv[2]) writeFileSync(process.argv[2], report + '\n')
  console.log(report)
} finally {
  await mf.dispose()
}
