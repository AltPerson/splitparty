// node test/realtime/api.mjs [sanitized-report.json]
// SPLITPARTY_FIVE_ROOMS=1 runs the five-room capacity workload instead.
// Production HTTP routes and real local workerd/D1/SQLite DO WebSockets.
import assert from 'node:assert/strict'
import console from 'node:console'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { URL } from 'node:url'
import { financeHeaders, runReport, require } from './runtime.mjs'

const { WebSocket } = require('ws')

await runReport(async (runtime, _, local) => {
  const sockets = []
  const checks = []
  const costs = []
  const protocol = 'splitparty.room.v1'
  const report = { checks, costs, migrations: runtime.migrations,
    scope: 'Local Miniflare; 30 subscriptions use two tabs per guest with the same cookie. Protocol clients close when receiving unavailable, as the browser does. No hosted duration/capacity verdict.' }

  async function until(predicate, label, timeout = 7000) {
    const deadline = Date.now() + timeout
    while (!predicate()) {
      if (Date.now() >= deadline) throw new Error('Timed out: ' + label)
      await delay(10, undefined, { signal: runtime.signal })
    }
  }

  async function call(path, { actor, method = 'GET', data, status = 200, code, headers = {} } = {}) {
    const response = await globalThis.fetch(runtime.origin + path, { method, headers: {
      Origin: runtime.origin, 'Content-Type': 'application/json', ...financeHeaders(method, path),
      ...(actor && { Cookie: actor.cookie, 'X-Expected-Guest-Id': actor.guestId }), ...headers,
    }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) })
    const text = await response.text()
    assert.ok([status].flat().includes(response.status), `${method} ${path.split('/').at(-1)}: ${response.status} ${text.slice(0,150)}`)
    const body = text ? JSON.parse(text) : null
    if (code) assert.equal(body?.error?.code, code)
    const meter = JSON.parse(response.headers.get('X-Test-Realtime') ?? 'null')
    return { body, meter, status: response.status, cookie: response.headers.get('Set-Cookie')?.split(';')[0] }
  }

  async function actor() {
    const result = await call('/api/session', { method: 'POST', status: 201 })
    assert.ok(result.cookie)
    return { cookie: result.cookie, guestId: result.body.guestId }
  }

  async function room(label) {
    const owner = await actor()
    const { body } = await call('/api/rooms', { actor: owner, method: 'POST', status: 201,
      data: { name: label, displayName: 'Owner' } })
    owner.id = body.room.participantId
    return { id: body.room.id, path: '/api/rooms/' + body.room.id, owner, actors: [owner],
      token: new URL(body.invitationUrl).hash.slice(1) }
  }

  async function join(room) {
    const member = await actor()
    const { body } = await call('/api/invitations/join', { actor: member, method: 'POST', status: 201,
      data: { token: room.token, displayName: 'Person ' + room.actors.length } })
    member.id = body.participantId
    room.actors.push(member)
    return member
  }

  async function snapshot(room, actor = room.owner) {
    return (await call(room.path + '/expenses?include=active', { actor })).body
  }

  function intent(view) {
    return { 'X-Membership-Version': String(view.details.room.membershipVersion),
      'X-Roster-Version': String(view.details.room.rosterVersion) }
  }

  async function revision(room) {
    return (await runtime.db.prepare('SELECT sync_revision AS value FROM rooms WHERE id=?').bind(room.id).first())?.value
  }

  function connect(room, actor, options = {}) {
    const connection = { actor, room, events: [], reads: [], failure: null, status: null, closeCode: null, autoRead: false }
    const origin = options.direct ? runtime.workerOrigin : runtime.origin
    const ws = new WebSocket(origin.replace('http:', 'ws:') + room.path + '/live',
      options.protocols ?? [protocol, 'guest.' + (options.expectedGuest ?? actor.guestId)],
      { headers: { Origin: options.origin ?? origin,
        ...(options.anonymous ? {} : { Cookie: actor.cookie }), ...options.headers } })
    connection.ws = ws
    sockets.push(connection)
    ws.on('message', bytes => {
      const event = runtime.parseFrame(bytes.toString())
      if (!event) return
      try {
        connection.events.push(event)
        // Match the browser protocol client: terminal data immediately releases its
        // connection. Server-initiated close timing is a separate transport check.
        if (event.type === 'unavailable' && options.autoCloseTerminal !== false) {
          const code = { room: 4004, access: 4001, capacity: 4008 }[event.reason]
          connection.ws.close(code, event.reason)
        }
        if (event.type === 'changed' && connection.autoRead) {
          const read = { revision: event.revision, done: false }
          connection.reads.push(read)
          snapshot(room, actor).then(value => { read.value = value; read.done = true }, error => { connection.failure = error })
        }
      } catch (error) { connection.failure = error }
    })
    ws.on('unexpected-response', (_request, response) => {
      connection.status = response.statusCode
      response.resume()
      ws.terminate()
    })
    ws.on('error', error => { if (connection.status === null) connection.failure = error })
    ws.on('close', code => { connection.closeCode = code })
    return connection
  }

  async function opened(room, actor) {
    const connection = connect(room, actor)
    await until(() => connection.events.some(event => event.type === 'ready') || connection.failure || connection.status,
      'subscription ready')
    assert.equal(connection.failure, null)
    assert.equal(connection.status, null)
    assert.equal(connection.ws.protocol, protocol)
    await snapshot(room, actor) // subscribe-before-read, as in the browser client.
    return connection
  }

  const changes = connection => connection.events.filter(event => event.type === 'changed')
  async function changed(connections, target) {
    await until(() => connections.every(connection => changes(connection).some(event => event.revision >= target)), 'broadcast')
    for (const connection of connections) {
      assert.equal(connection.failure, null)
      assert.ok(changes(connection).every(event => Object.keys(event).sort().join(',') === 'revision,type'))
    }
  }

  async function closeConnections(connections) {
    for (const connection of connections) if (connection.ws.readyState === 1) connection.ws.close(1000)
    await until(() => connections.every(connection => connection.closeCode !== null), 'connections closed')
  }

  async function quiet(connections, action) {
    const before = connections.map(connection => changes(connection).length)
    await action()
    await delay(120, undefined, { signal: runtime.signal })
    assert.deepEqual(connections.map(connection => changes(connection).length), before)
  }

  function delta(after, before) {
    assert.equal(after.generation, before.generation, 'Meter must not silently cross a hibernation reset')
    return Object.fromEntries(['attempts','covered','reads','writes','sessionWrites']
      .map(key => [key, after[key] - before[key]]))
  }

  function httpTotals(start) {
    return runtime.requests.slice(start).reduce((total, request) => {
      total.requests++
      for (const key of ['attempts','covered','reads','writes','sessionWrites']) total[key] += request.meter?.[key] ?? 0
      return total
    }, { requests: 0, attempts: 0, covered: 0, reads: 0, writes: 0, sessionWrites: 0 })
  }

  async function runCost(room, connections, expense) {
    const before = await runtime.control(room.id, 'stats')
    const start = runtime.requests.length
    const readStart = connections.reduce((sum, connection) => sum + connection.reads.length, 0)
    const view = await snapshot(room)
    const headers = { ...intent(view), 'X-SplitParty-Overview': '1' }
    for (const connection of connections) connection.autoRead = true
    for (let i = 0; i < 10; i++) {
      const nextAmount = expense.amount + 1
      const { body } = await call(room.path + '/expenses/' + expense.id, { actor: room.owner, method: 'PATCH',
        headers, data: { description: expense.description, amount: nextAmount, payerId: expense.payerId,
          consumerIds: expense.consumerIds, expectedRevision: expense.revision } })
      Object.assign(expense, body.expense)
      const current = await revision(room)
      await changed(connections, current)
      await until(() => connections.every(connection => connection.failure ||
        connection.reads.some(read => read.revision >= current && read.done)), 'subscriber snapshot')
      for (const connection of connections) {
        if (connection.failure) throw connection.failure
        assert.equal(connection.reads.at(-1).value.expenses.find(item => item.id === expense.id).amount, nextAmount)
      }
    }
    for (const connection of connections) connection.autoRead = false
    const after = await runtime.control(room.id, 'stats')
    const reads = connections.reduce((sum, connection) => sum + connection.reads.length, 0) - readStart
    assert.equal(reads, connections.length * 10)
    const cost = { subscribers: connections.length, distinctGuests: 15, meaningfulEdits: 10, subscriberSnapshotGets: reads,
      http: httpTotals(start), roomDO: delta(after, before) }
    assert.equal(cost.http.attempts, cost.http.covered)
    assert.equal(cost.roomDO.attempts, cost.roomDO.covered)
    costs.push(cost)
    console.log('PASS cost scenario:', JSON.stringify(cost))
  }

  async function fiveRoomCost() {
    const fixtures = []
    for (let index = 0; index < 5; index++) {
      const current = await room('Five-room capacity ' + index)
      while (current.actors.length < 15) await join(current)
      const view = await snapshot(current)
      const { body } = await call(current.path + '/expenses', { actor: current.owner, method: 'POST', status: 201,
        headers: intent(view), data: { description: 'Capacity expense', amount: 30000,
          payerId: current.owner.id, consumerIds: current.actors.map(actor => actor.id) } })
      const connections = await Promise.all(current.actors.map(actor => opened(current, actor)))
      fixtures.push({ current, connections, expense: body.expense })
    }
    for (const { current } of fixtures) assert.equal((await runtime.control(current.id,'stats')).sockets,15)
    for (const { current, connections, expense } of fixtures) await runCost(current, connections, expense)
    checks.push({ name: 'Five rooms with 15 simultaneous subscriptions each', result: 'PASS' })
  }

  async function checkSnapshotCosts(room) {
    const samples = []
    for (const options of ['', '&personal=1', '&pairedHistory=1', '&pairedHistory=1&personal=1']) {
      const { meter } = await call(room.path + '/expenses?include=active' + options, { actor: room.owner })
      assert.equal(meter.covered, meter.attempts)
      assert.ok(meter.attempts >= 3)
      assert.equal(meter.writes, 0)
      samples.push(meter)
    }
    // Each request includes the same session check outside the snapshot batch.
    assert.deepEqual(samples.map(sample => sample.attempts - samples[0].attempts), [0, 1, 2, 3])
    report.activeSnapshots = samples
  }

  async function fullAcceptance() {
    const main = await room('Realtime acceptance')
    await checkSnapshotCosts(main)
    const member = await join(main)
    const pair = [await opened(main, main.owner), await opened(main, member)]
    await join(main)
    await changed(pair, await revision(main))
    assert.equal((await snapshot(main, member)).details.participants.length, 3)
    checks.push({ name: 'Live join and subscribe-before-snapshot', result: 'PASS' })

    const outsider = await actor()
    for (const [label, options, expected] of [
      ['Origin', { origin: 'https://outside.invalid' }, 403],
      ['expected guest', { expectedGuest: outsider.guestId }, 409],
      ['anonymous cookie', { anonymous: true }, 401],
      ['protocol shape', { protocols: [protocol] }, 400],
    ]) {
      const denied = connect(main, main.owner, options)
      await until(() => denied.status !== null, label + ' refusal')
      assert.equal(denied.status, expected)
    }
    const foreign = connect(main, outsider)
    await until(() => foreign.closeCode !== null, 'foreign member refusal')
    assert.equal(foreign.closeCode, 4004)
    assert.deepEqual(foreign.events, [{ type: 'unavailable', reason: 'room' }])
    assert.equal(foreign.events.some(event => event.type === 'ready'), false)
    checks.push({ name: 'Origin, expected identity, cookie, protocol and room isolation', result: 'PASS' })

    let view = await snapshot(main)
    const input = { description: 'Food', amount: 12_300, payerId: main.owner.id, consumerIds: main.actors.map(actor => actor.id) }
    const saved = await call(main.path + '/expenses', { actor: main.owner, method: 'POST', status: 201,
      data: input, headers: { ...intent(view), 'X-SplitParty-Overview': '1' } })
    const expense = saved.body.expense
    await changed(pair, await revision(main))
    assert.equal((await snapshot(main, member)).expenses[0].amount, 12_300)
    await quiet(pair, async () => {
      await call(main.path + '/expenses/' + expense.id, { actor: main.owner, method: 'PATCH',
        data: { ...input, expectedRevision: 1 }, headers: intent(view) })
      await call(main.path + '/expenses/' + expense.id, { actor: member, method: 'PATCH', status: 403,
        code: 'expense_creator_required', data: { ...input, amount: 12_400, expectedRevision: 1 }, headers: intent(view) })
      await call(main.path + '/expenses/' + expense.id, { actor: main.owner, method: 'PATCH', status: 409,
        code: 'stale_expense_revision', data: { ...input, amount: 12_400, expectedRevision: 999 }, headers: intent(view) })
    })
    checks.push({ name: 'Committed add broadcasts; canonical no-op and refused writes do not', result: 'PASS' })

    await quiet(pair, async () => {
      const result = await call(main.path + '/expenses/' + expense.id, { actor: main.owner, method: 'PATCH',
        data: { ...input, amount: 12_400, expectedRevision: 1 }, headers: { ...intent(view), 'X-Test-Drop-Notify': '1' } })
      Object.assign(expense, result.body.expense)
    })
    const beforeRepair = await runtime.control(main.id, 'stats')
    const repaired = await runtime.control(main.id, 'repair')
    await changed(pair, await revision(main))
    assert.equal((await snapshot(main, member)).expenses.find(item => item.id === expense.id).amount, 12_400)
    assert.equal(delta(repaired, beforeRepair).writes, 0)
    checks.push({ name: 'Lost notification repaired from committed D1 revision', result: 'PASS' })

    const disposable = await call(main.path + '/expenses', { actor: main.owner, method: 'POST', status: 201,
      data: { ...input, description: 'Disposable' }, headers: intent(view) })
    await changed(pair, await revision(main))
    const beforeExpenseDelete = await revision(main)
    await call(main.path + '/expenses/' + disposable.body.expense.id, { actor: main.owner, method: 'DELETE',
      data: { expectedRevision: disposable.body.expense.revision }, headers: intent(view) })
    assert.equal(await revision(main), beforeExpenseDelete + 1)
    await changed(pair, beforeExpenseDelete + 1)
    assert.equal((await snapshot(main, member)).expenses.length, 1)
    checks.push({ name: 'Expense delete changes every subscribed snapshot', result: 'PASS' })

    await closeConnections(pair)
    await delay(80, undefined, { signal: runtime.signal })
    const empty = await runtime.control(main.id, 'stats')
    assert.equal(empty.sockets, 0)
    assert.equal(empty.alarm, null)
    const emptyRepair = await runtime.control(main.id, 'repair')
    assert.equal(delta(emptyRepair, empty).attempts, 0)
    assert.equal(emptyRepair.alarm, null)
    checks.push({ name: 'Zero subscribers stop alarms and D1 repair reads', result: 'PASS' })

    while (main.actors.length < 15) await join(main)
    view = await snapshot(main)
    const fullInput = { ...input, consumerIds: main.actors.map(actor => actor.id), amount: 15_000 }
    for (let i = 1; i < 50; i++) {
      await call(main.path + '/expenses', { actor: main.owner, method: 'POST', status: 201,
        data: fullInput, headers: intent(view) })
    }
    const fifteen = []
    for (const participant of main.actors) fifteen.push(await opened(main, participant))
    await quiet(fifteen, () => call(main.path + '/expenses', { actor: main.owner, method: 'POST', status: 409,
      code: 'expense_limit_reached', data: fullInput, headers: intent(view) }))
    checks.push({ name: 'Fifteen live profiles, fifty expenses and cap refusal', result: 'PASS' })

    const warm = await runtime.control(main.id, 'stats')
    await delay(12_000, undefined, { signal: runtime.signal })
    const resumed = await runtime.control(main.id, 'stats')
    assert.equal(resumed.sockets, 15)
    checks.push({ name: 'Connections survive idle hibernation',
      result: warm.generation !== resumed.generation ? 'PASS' : 'NOT TESTED',
      observation: warm.generation !== resumed.generation ? 'DO constructor restarted with all 15 sockets retained' : 'Local runtime did not evict the object during the 12-second window' })

    await runCost(main, fifteen, expense)
    const ownerSecondTab = await opened(main, main.owner)
    const ownerThirdTab = connect(main, main.owner)
    await until(() => ownerThirdTab.closeCode !== null, 'per-guest connection cap')
    assert.equal(ownerThirdTab.closeCode, 4008)
    assert.equal(ownerThirdTab.events.some(event => event.type === 'ready'), false)
    assert.equal((await runtime.control(main.id, 'stats')).sockets, 16)
    await closeConnections([ownerSecondTab])
    const thirty = [...fifteen]
    for (const participant of main.actors) thirty.push(await opened(main, participant))
    assert.equal((await runtime.control(main.id, 'stats')).sockets, 30)
    const excess = connect(main, main.owner)
    await until(() => excess.closeCode !== null, 'connection cap')
    assert.equal(excess.closeCode, 4008)
    assert.equal(excess.events.some(event => event.type === 'ready'), false)
    await runCost(main, thirty, expense)
    checks.push({ name: 'Fifteen/thirty subscriber delivery and connection caps', result: 'PASS' })

    const deadlines = (await runtime.db.prepare('SELECT token_hash,idle_expires_at,absolute_expires_at FROM guest_sessions ORDER BY token_hash').all()).results
    const idleBefore = await runtime.control(main.id, 'stats')
    await quiet(thirty, () => runtime.control(main.id, 'repair'))
    const idleAfter = await runtime.control(main.id, 'stats')
    assert.deepEqual((await runtime.db.prepare('SELECT token_hash,idle_expires_at,absolute_expires_at FROM guest_sessions ORDER BY token_hash').all()).results, deadlines)
    const idleCost = delta(idleAfter, idleBefore)
    assert.equal(idleCost.writes, 0)
    costs.push({ subscribers: 30, unchangedRoomRepair: idleCost, snapshotGets: 0 })
    checks.push({ name: 'Unchanged repair reauthorizes without renewal or client refetch', result: 'PASS' })

    view = await snapshot(main)
    const selection = view.expenses.map(item => ({ expenseId: item.id, expectedRevision: item.revision }))
    await quiet(thirty, () => call(main.path + '/settlements/preview', { actor: main.owner, method: 'POST',
      data: { selection }, headers: intent(view) }))
    const beforeSeal = await revision(main)
    await call(main.path + '/settlements', { actor: main.owner, method: 'POST', status: 201,
      data: { selection, confirmed: true }, headers: intent(view) })
    assert.equal(await revision(main), beforeSeal + 1)
    await changed(thirty, beforeSeal + 1)
    assert.equal((await snapshot(main, member)).finalizedCount, 50)
    checks.push({ name: 'Read-only preview sends no event; fifty-expense final sends one revision', result: 'PASS' })

    const revoked = main.actors.at(-1)
    const beforeRevoke = await revision(main)
    await call('/api/session', { actor: revoked, method: 'DELETE', status: 204 })
    assert.equal(await revision(main), beforeRevoke)
    await runtime.control(main.id, 'repair')
    const revokedSockets = thirty.filter(connection => connection.actor === revoked)
    await until(() => revokedSockets.every(connection => connection.closeCode !== null), 'revoked sockets')
    assert.ok(revokedSockets.every(connection => connection.closeCode === 4001))
    await call(main.path + '/expenses?include=active', { actor: revoked, status: 401, code: 'session_required' })
    checks.push({ name: 'Session revocation closes both tabs even without room revision change', result: 'PASS' })

    await call(main.path + '/delete', { actor: member, method: 'POST', status: 403, code: 'organizer_required' })
    const deleted = await call(main.path + '/delete', { actor: main.owner, method: 'POST', status: [200,202] })
    const remaining = thirty.filter(connection => connection.actor !== revoked)
    await until(() => remaining.every(connection => connection.closeCode !== null), 'deleted room sockets')
    assert.ok(remaining.every(connection => connection.closeCode === 4004))
    assert.equal((await runtime.control(main.id, 'stats')).alarm, null)
    checks.push({ name: 'Manual delete closes all subscribed viewers', result: 'PASS', httpStatus: deleted.status })

    const small = await room('Purge before notification')
    const smallMember = await join(small)
    const smallSockets = [await opened(small, small.owner), await opened(small, smallMember)]
    await call(small.path + '/delete', { actor: small.owner, method: 'POST' })
    await until(() => smallSockets.every(connection => connection.closeCode !== null), 'purged room notification')
    assert.equal(await runtime.db.prepare('SELECT 1 FROM rooms WHERE id=?').bind(small.id).first(), null)
    assert.ok(smallSockets.every(connection => connection.closeCode === 4004))
    checks.push({ name: 'Physical purge before notify is recognized as terminal', result: 'PASS' })

    const expiring = await room('Accelerated expiry fixture')
    const expiringMember = await join(expiring)
    const expiringSockets = [await opened(expiring, expiring.owner), await opened(expiring, expiringMember)]
    await runtime.db.prepare('UPDATE rooms SET created_at=unixepoch()-86400+2 WHERE id=?').bind(expiring.id).run()
    await delay(2200, undefined, { signal: runtime.signal })
    await runtime.control(expiring.id, 'repair')
    await until(() => expiringSockets.every(connection => connection.closeCode !== null), 'expired room sockets')
    assert.ok(expiringSockets.every(connection => connection.closeCode === 4004))
    assert.equal((await runtime.control(expiring.id, 'stats')).alarm, null)
    await call(expiring.path + '/expenses?include=active', { actor: expiring.owner, status: 404, code: 'room_not_found' })
    checks.push({ name: 'Room expiry terminates subscriptions and alarms', result: 'PASS',
      observation: 'Disposable fixture deadline advanced; not a natural 24-hour test' })

  }

  local.clients = () => { for (const connection of sockets) if (connection.ws.readyState !== 3) connection.ws.terminate() }
  if (process.env.SPLITPARTY_FIVE_ROOMS === '1') await fiveRoomCost()
  else await fullAcceptance()
  assert.deepEqual((await runtime.db.prepare('PRAGMA foreign_key_check').all()).results, [])
  report.http = httpTotals(0)
  report.result = 'PASS'
  return report
})
