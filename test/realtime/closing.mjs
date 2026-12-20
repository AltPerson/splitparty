// node test/realtime/closing.mjs [sanitized-report.json]
// Targeted regression for retained closing sockets, rejected upgrades and hibernation.
import assert from 'node:assert/strict'
import console from 'node:console'
import { writeFileSync } from 'node:fs'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { URL } from 'node:url'
import { closeResources, startRuntime, require } from './runtime.mjs'

const { WebSocket } = require('ws')
const runtime = await startRuntime()
const clients = []
const report = { scope: 'Local workerd; raw clients do not close on terminal JSON. Host transport lifetime/billed duration are not measured.', checks: [] }

async function until(predicate, label, timeout = 5000) {
  const deadline = Date.now() + timeout
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('Timed out: ' + label)
    await delay(10)
  }
}

async function http(path, actor, method = 'GET', data) {
  const response = await globalThis.fetch(runtime.origin + path, { method, headers: {
    Origin: runtime.origin, 'Content-Type': 'application/json',
    ...(actor ? { Cookie: actor.cookie, 'X-Expected-Guest-Id': actor.guestId } : {}),
  }, ...(data ? { body: JSON.stringify(data) } : {}) })
  assert.ok(response.ok, `${method} ${path.split('/').at(-1)} returned ${response.status}`)
  return { body: response.status === 204 ? null : await response.json(),
    cookie: response.headers.get('Set-Cookie')?.split(';')[0] }
}

async function actor() {
  const result = await http('/api/session', null, 'POST')
  return { cookie: result.cookie, guestId: result.body.guestId }
}

async function room() {
  const owner = await actor()
  const { body } = await http('/api/rooms', owner, 'POST', { name: 'Closing regression', displayName: 'Owner' })
  return { id: body.room.id, path: '/api/rooms/' + body.room.id, owner,
    token: new URL(body.invitationUrl).hash.slice(1) }
}

async function connect(room, actor, ignoreClose = false) {
  const client = { ready: false, terminal: null, closeCode: null, failure: null, ignoredClose: [], started: Date.now(), closeAfterMs: null }
  const ws = new WebSocket(runtime.workerOrigin.replace('http:', 'ws:') + room.path + '/live',
    ['splitparty.room.v1', 'guest.' + actor.guestId],
    { headers: { Origin: runtime.workerOrigin, Cookie: actor.cookie }, closeTimeout: 60_000 })
  client.ws = ws
  clients.push(client)
  ws.on('open', () => {
    if (ignoreClose) {
      // Deliberately emulate a peer that never acknowledges a received Close
      // frame. This is test-only ws internals, not a production client behavior.
      ws._receiver.removeAllListeners('conclude')
      ws._receiver.on('conclude', code => client.ignoredClose.push(code))
    }
  })
  ws.on('message', bytes => {
    const text = bytes.toString()
    if (text === 'pong') return
    const event = JSON.parse(text)
    if (event.type === 'ready') client.ready = true
    if (event.type === 'unavailable') client.terminal = event.reason
  })
  ws.on('close', code => { client.closeCode = code; client.closeAfterMs = Date.now() - client.started })
  ws.on('error', error => { client.failure = error.message })
  await until(() => client.ready || client.terminal || client.failure, 'subscription disposition')
  assert.equal(client.failure, null)
  return client
}

let failure
try {
  const capacity = await room()
  const capacityClients = []
  for (let i = 0; i < 4; i++) {
    const client = await connect(capacity, capacity.owner, true)
    capacityClients.push(client)
    if (client.ready) client.ws.send('not a supported client command')
    await until(() => client.ignoredClose.length === 1, 'server Close frame')
  }
  assert.equal(capacityClients.filter(client => client.ready).length, 2)
  assert.equal(capacityClients.filter(client => client.terminal === 'capacity').length, 2)
  const initialCapacity = await runtime.control(capacity.id, 'stats')
  assert.equal(initialCapacity.sockets, 2)
  assert.equal(initialCapacity.terminalSockets, 2)
  assert.equal(initialCapacity.alarm, null)
  report.checks.push({ name: 'Closing peers retain the two-per-guest slots; repeat refusals do not join the DO', result: 'PASS', retained: 2, refused: 2 })

  const revokedRoom = await room()
  const member = await actor()
  await http('/api/invitations/join', member, 'POST', { token: revokedRoom.token, displayName: 'Member' })
  const revoked = [await connect(revokedRoom, member), await connect(revokedRoom, member, true)]
  await http('/api/session', member, 'DELETE')
  await runtime.control(revokedRoom.id, 'repair')
  await until(() => revoked.every(client => client.terminal === 'access'), 'revoked terminal event')

  const deletedRoom = await room()
  const deleted = [await connect(deletedRoom, deletedRoom.owner), await connect(deletedRoom, deletedRoom.owner, true)]
  await http(deletedRoom.path + '/delete', deletedRoom.owner, 'POST')
  await until(() => deleted.every(client => client.terminal === 'room'), 'deleted terminal event')

  const fixtures = [capacity, revokedRoom, deletedRoom]
  const initial = await Promise.all(fixtures.map(fixture => runtime.control(fixture.id, 'stats')))
  // Two actual eviction/wake cycles expose workerd #7595, where a closing
  // socket can report OPEN after revival. A terminal attachment must still win.
  await delay(12_000)
  const middle = await Promise.all(fixtures.map(fixture => runtime.control(fixture.id, 'stats')))
  await delay(12_000)
  const final = await Promise.all(fixtures.map(fixture => runtime.control(fixture.id, 'stats')))
  for (let i = 0; i < fixtures.length; i++) {
    assert.notEqual(initial[i].generation, middle[i].generation, 'The DO must hibernate even while rejected peers ignore Close')
    assert.notEqual(middle[i].generation, final[i].generation, 'The second hibernation must be observed')
    assert.equal(final[i].sockets, i === 0 ? 2 : 1)
    assert.equal(final[i].terminalSockets, final[i].sockets)
    assert.equal(final[i].alarm, null)
    const repaired = await runtime.control(fixtures[i].id, 'repair')
    assert.equal(repaired.attempts, final[i].attempts, 'Terminal-only repair must not read D1')
    assert.equal(repaired.alarm, null)
  }
  report.checks.push({ name: 'Rejected raw peers cannot pin the DO; all three objects hibernate twice', result: 'PASS' })
  report.checks.push({ name: 'Terminal tombstones survive revival and stop reads/alarms', result: 'PASS',
    retainedStates: final.map(value => value.socketStates), extraD1Queries: 0 })
  assert.equal(revoked[0].closeCode, 4001)
  assert.equal(deleted[0].closeCode, 4004)
  assert.equal(revoked[1].closeCode, null)
  assert.equal(deleted[1].closeCode, null)
  report.checks.push({ name: 'Accepted raw peers receive revocation/deletion Close codes', result: 'PASS',
    revocationCloseAfterMs: revoked[0].closeAfterMs, deletionCloseAfterMs: deleted[0].closeAfterMs })
  report.limitation = 'Peers that deliberately ignore Close remain physically retained after the observation window. Their slots stay occupied; terminal peers receive no broadcast, renewal or alarm work. No hosted force-close deadline is claimed.'
  report.result = 'PASS'
} catch (error) {
  failure = error
  report.result = 'FAIL'
  report.error = error instanceof Error ? error.message : String(error)
} finally {
  await closeResources({
    report: () => {
      if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(report, null, 2) + '\n')
      console.log(JSON.stringify(report, null, 2))
    },
    clients: () => { for (const client of clients) client.ws.terminate() },
    runtime: () => runtime.close(),
  }, failure)
}
