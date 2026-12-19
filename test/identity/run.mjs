import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import console from 'node:console'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { readdirSync, writeFileSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import { URL } from 'node:url'
import { expenseCreateProtocol, financialProtocol, financialProtocolHeader, isFinancialPath } from '../../domain/financial-protocol.ts'
import { testRooms } from './rooms.mjs'
import { testExpenses } from './expenses.mjs'
import { testSettlements, verifySettlementUpgrade } from './settlements.mjs'
import { prepareAllocationUpgrade, testAllocationUpgrade } from './allocation-upgrade.mjs'
import { testProfileAccess } from './profile-access.mjs'
import { testLifecycle } from './lifecycle.mjs'
import { measureReferenceVisibility, measureAttemptBudget, measureRoomBudgets, replayUtcCohorts, testAdmission, testCapacity } from './capacity.mjs'
import { testCalculator } from './calculator.mjs'

const storage = await mkdtemp(join(tmpdir(), 'splitparty-identity-'))
const local = ['--local', '--persist-to', storage]
const options = {
  cwd: new URL('../../', import.meta.url),
  env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
}
const wrangler = 'node_modules/wrangler/bin/wrangler.js'
const sessionPath = '/api/session'
const statusPath = '/api/session/status'
const recoveryPath = '/api/recovery'
const redeemPath = '/api/recovery/redeem'
const hash = (secret) => createHash('sha256').update(secret).digest('hex')
const direct = process.argv.includes('--direct')
let directRuntime
let origin
let server
let serverExited
let serverLog

async function getDirectRuntime() {
  if (!directRuntime) {
    const { createDirectRuntime } = await import('./direct-runtime.mjs')
    directRuntime = await createDirectRuntime(storage)
  }
  return directRuntime
}

async function migrate(action, timeout) {
  if (direct) {
    const runtime = await getDirectRuntime()
    if (action === 'apply') await runtime.applyMigrations()
    else await runtime.verifyMigrations()
    return
  }
  const migrated = spawnSync(process.execPath, [wrangler, 'd1', 'migrations', action, 'DB',
    '--config', 'wrangler.jsonc', ...local], { ...options, stdio: 'inherit', timeout })
  if (migrated.error) throw migrated.error
  assert.equal(migrated.status, 0, `D1 migrations ${action} failed`)
}

async function send(path, { method = 'GET', cookie, data, body, headers = {}, from = origin, finance = true } = {}) {
  const url = new URL(path, origin)
  // Existing setup calls represent distinct purchases. Protocol tests opt out
  // with finance:false and provide their own exact headers.
  if (finance && method === 'POST' && path.endsWith('/expenses')) {
    const scope = {}
    if (cookie) {
      const guest = (await (await send(sessionPath, { cookie })).json()).guestId
      if (guest) scope['X-Expected-Guest-Id'] = guest
      if (!('X-Membership-Version' in headers || 'X-Roster-Version' in headers)) {
        const { room } = await (await send(path.slice(0,-9), { cookie })).json()
        if (room) {
          scope['X-Membership-Version'] = String(room.membershipVersion)
          scope['X-Roster-Version'] = String(room.rosterVersion)
        }
      }
    }
    headers = { [financialProtocolHeader]: expenseCreateProtocol, 'Idempotency-Key': globalThis.crypto.randomUUID(), ...scope, ...headers }
  }
  if (finance && isFinancialPath(path)) headers = { [financialProtocolHeader]: financialProtocol, ...headers }
  if (method !== 'GET' && method !== 'HEAD' && from !== null) headers = { ...headers, Origin: from }
  if (cookie) headers = { ...headers, Cookie: cookie }
  if (data !== undefined) {
    headers = { ...headers, 'Content-Type': 'application/json' }
    body = JSON.stringify(data)
  }
  const signal = globalThis.AbortSignal.timeout(7_000)
  if (direct) return (await getDirectRuntime()).dispatchFetch(url, { method, headers, body, signal })
  if (url.protocol === 'http:') return globalThis.fetch(url, { method, headers, body, signal })

  // Trust Wrangler's disposable self-signed certificate only for this test HTTPS request.
  return new Promise((resolve, reject) => {
    const req = httpsRequest(url, { method, headers, signal, rejectUnauthorized: false }, (response) => {
      response.setEncoding('utf8')
      let text = ''
      response.on('data', (chunk) => { text += chunk })
      response.once('error', reject)
      response.once('end', () => resolve(new globalThis.Response(text || null, {
        status: response.statusCode, headers: response.headers,
      })))
    })
    req.once('error', reject)
    req.end(body)
  })
}

async function expectResponse(path, status, opts) {
  const response = await send(path, opts)
  assert.equal(response.status, status, `${opts?.method ?? 'GET'} ${path}`)
  if (!path.startsWith('/__')) {
    assert.equal(response.headers.get('Cache-Control'), 'no-store')
    assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer')
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), null)
    if (status >= 400) assert.equal(response.headers.get('Set-Cookie'), null)
  }
  return response
}

async function expectError(path, status, code, opts) {
  const response = await expectResponse(path, status, opts)
  assert.deepEqual(await response.json(), { error: { code } })
}

const state = async () => (await expectResponse('/__fixture', 200, { method: 'POST', data: { action: 'state' } })).json()
const fixture = (action, values) => expectResponse('/__fixture', 204, { method: 'POST', data: { action, ...values } })
const secretOf = (cookie) => cookie.slice(cookie.indexOf('=') + 1)
const sessionRow = (saved, cookie) => saved.sessions.find((row) => row.token_hash === hash(secretOf(cookie)))

function assertCookie(header, name, secure, age) {
  assert.ok(header, 'Session cookie is missing')
  const [cookie, ...flags] = header.split('; ')
  assert.ok(cookie.startsWith(`${name}=`))
  assert.ok(age === 0 ? secretOf(cookie) === '' : /^[A-Za-z0-9_-]{43}$/.test(secretOf(cookie)))
  const expected = ['Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${age}`]
  if (secure) expected.push('Secure')
  assert.deepEqual(flags.sort(), expected.sort())
  return cookie
}

async function create(cookie, secure = false, age = 7 * 86_400) {
  const response = await expectResponse(sessionPath, 201, { method: 'POST', cookie })
  const { guestId } = await response.json()
  assert.match(guestId, /^[0-9a-f-]{36}$/)
  return { guestId, cookie: assertCookie(response.headers.get('Set-Cookie'), secure ? '__Host-splitparty' : 'splitparty-dev', secure, age) }
}

async function issue(cookie) {
  const response = await expectResponse(recoveryPath, 201, { method: 'POST', cookie })
  const { recoveryUrl, expiresAt } = await response.json()
  const url = new URL(recoveryUrl)
  assert.equal(url.origin, origin)
  assert.equal(url.pathname, '/recover')
  assert.equal(url.search, '')
  const token = url.hash.slice(1)
  assert.match(token, /^[A-Za-z0-9_-]{43}$/)
  return { token, expiresAt }
}

const rejectRecovery = (token) => expectError(redeemPath, 400, 'invalid_recovery', { method: 'POST', data: { token } })
const rejectSession = (cookie) => expectError(sessionPath, 401, 'session_required', { cookie })

async function withFault(fault, test) {
  await fixture('fault', { fault })
  try { await test() } finally { await fixture('clear') }
}

async function testSessions() {
  await expectError(`${sessionPath}?guestId=forged`, 401, 'session_required', { headers: { 'X-Guest-Id': 'forged' } })
  await expectError(recoveryPath, 401, 'session_required', { method: 'POST', headers: { 'X-Guest-Id': 'forged' } })
  for (const from of [null, 'null', 'https://other.example', origin.replace('127.0.0.1', 'localhost')]) {
    await expectError(sessionPath, 403, 'invalid_origin', { method: 'POST', from })
  }
  await expectError(sessionPath, 400, 'unexpected_body', { method: 'POST', data: { guestId: 'forged' } })
  const before = await state()
  await withFault('session-insert', async () => {
    await expectError(sessionPath, 500, 'identity_operation_failed', { method: 'POST' })
    assert.deepEqual(await state(), before, 'Failed session write left a guest or session')
  })

  const forged = `splitparty-dev=${'A'.repeat(43)}`
  const a = await create(forged)
  assert.ok(a.cookie !== forged, 'Server reused an attacker-selected token')
  const initial = sessionRow(await state(), a.cookie)
  assert.equal(initial.idle_expires_at - initial.created_at, 2 * 86_400)
  assert.equal(initial.absolute_expires_at - initial.created_at, 7 * 86_400)
  const seen = await expectResponse(`${sessionPath}?guestId=forged`, 200, { cookie: a.cookie })
  assert.deepEqual(await seen.json(), { guestId: a.guestId })
  const reused = await expectResponse(sessionPath, 200, { method: 'POST', cookie: a.cookie })
  assert.deepEqual(await reused.json(), { guestId: a.guestId })
  assert.equal(reused.headers.get('Set-Cookie'), null)
  const saved = await state()
  assert.equal(saved.guests.length, 1)
  assert.equal(saved.sessions.length, 1)
  assert.equal(sessionRow(saved, a.cookie).guest_id, a.guestId)
  assert.ok(!JSON.stringify(saved).includes(secretOf(a.cookie)), 'Raw session token stored')
  await rejectSession(`${a.cookie}; ${forged}`)
  return a
}

async function testExpiryAndLogout() {
  const idle = await create()
  await fixture('expire-idle', { hash: hash(secretOf(idle.cookie)) })
  await rejectSession(idle.cookie)
  await expectError(recoveryPath, 401, 'session_required', { method: 'POST', cookie: idle.cookie })
  const absolute = await create()
  await fixture('near-absolute', { hash: hash(secretOf(absolute.cookie)) })
  const beforeAbsolute = sessionRow(await state(), absolute.cookie)
  const passive = await expectResponse(sessionPath, 200, { cookie: absolute.cookie })
  assert.equal(passive.headers.get('Set-Cookie'), null)
  assert.deepEqual(sessionRow(await state(), absolute.cookie), beforeAbsolute)
  await fixture('expire-absolute', { hash: hash(secretOf(absolute.cookie)) })
  await rejectSession(absolute.cookie)
  const outgoing = await create()
  await expectError(sessionPath, 403, 'invalid_origin', { method: 'DELETE', cookie: outgoing.cookie, from: 'https://other.example' })
  await expectResponse(sessionPath, 200, { cookie: outgoing.cookie })
  const loggedOut = await expectResponse(sessionPath, 204, { method: 'DELETE', cookie: outgoing.cookie })
  assertCookie(loggedOut.headers.get('Set-Cookie'), 'splitparty-dev', false, 0)
  await rejectSession(outgoing.cookie)
  assert.ok(sessionRow(await state(), outgoing.cookie).revoked_at !== null)
}

async function testSessionActivity(other) {
  const { cookie, guestId } = await create()
  const key = hash(secretOf(cookie))
  await fixture('short-idle', { hash: key })
  const before = sessionRow(await state(), cookie)
  const expected = { 'X-Expected-Guest-Id': guestId }
  const intent = { 'X-Session-Activity': 'explicit', 'Sec-Fetch-Site': 'same-origin' }
  // A missing room isolates session activity from any successful product write.
  const room = '/api/rooms/' + globalThis.crypto.randomUUID()
  const active = { ...expected, ...intent }
  await expectError('/api/invitations/preview', 400, 'invalid_body', { method: 'POST', cookie, data: {} })
  await expectError(room + '/settlements/preview', 404, 'room_not_found', { method: 'POST', cookie, data: {} })
  await expectError(room + '/settlements', 404, 'room_not_found', { cookie, headers: active })
  for (const suffix of ['/expenses', '/calculations']) {
    await expectError(room + suffix, 404, 'room_not_found', { cookie, headers: expected })
  }
  await expectResponse(sessionPath, 200, { cookie })
  await expectResponse('/api/rooms', 200, { cookie, headers: expected })
  await expectResponse('/api/rooms', 200, { cookie, headers: intent })
  for (const path of ['/api/rooms/allowance', statusPath]) {
    await expectResponse(path, 200, { cookie, headers: { ...expected, ...intent } })
  }
  for (const headers of [
    { ...intent, Origin: 'https://other.example' },
    { ...intent, 'Sec-Fetch-Site': 'same-site' },
    { ...intent, Origin: 'null' },
    { ...intent, 'X-Session-Activity': 'true' },
    { 'X-Session-Activity': 'explicit' },
  ]) {
    await expectResponse(sessionPath, 200, { cookie, headers })
  }
  await expectError('/api/rooms', 409, 'identity_changed', {
    cookie, headers: { ...intent, 'X-Expected-Guest-Id': other.guestId },
  })
  await expectError(sessionPath, 400, 'invalid_expected_guest', {
    cookie, headers: { ...intent, 'X-Expected-Guest-Id': 'invalid' },
  })
  assert.deepEqual(sessionRow(await state(), cookie), before)

  await expectResponse('/api/rooms', 200, { cookie, headers: { ...expected, ...intent } })
  const touched = sessionRow(await state(), cookie)
  assert.ok(touched.idle_expires_at > before.idle_expires_at)
  assert.equal(touched.absolute_expires_at, before.absolute_expires_at)
  assert.equal((await expectResponse(sessionPath, 200, { cookie })).headers.get('Set-Cookie'), null)
  assert.deepEqual(sessionRow(await state(), cookie), touched)

  for (const [suffix, method] of [['/expenses', 'GET'], ['/calculations', 'GET'], ['/settlements', 'POST']]) {
    await fixture('short-idle', { hash: key })
    const shortened = sessionRow(await state(), cookie)
    await expectError(room + suffix, 404, 'room_not_found', { method, cookie, headers: active })
    const renewed = sessionRow(await state(), cookie)
    assert.ok(renewed.idle_expires_at > shortened.idle_expires_at, method + ' ' + suffix)
    assert.equal(renewed.absolute_expires_at, shortened.absolute_expires_at)
  }

  await fixture('expire-idle', { hash: key })
  const expired = sessionRow(await state(), cookie)
  await expectError(sessionPath, 401, 'session_required', { cookie, headers: { ...expected, ...intent } })
  await expectError('/api/rooms', 401, 'session_required', { cookie, headers: expected })
  assert.deepEqual(sessionRow(await state(), cookie), expired)
}

async function testSessionStatus(other) {
  const source = await create()
  const { cookie, guestId } = source
  const headers = { 'X-Expected-Guest-Id': guestId }
  await issue(cookie)
  await fixture('short-idle', { hash: hash(secretOf(cookie)) })
  const before = await state()
  for (let count = 0; count < 3; count++) {
    const response = await expectResponse(statusPath, 200, { cookie, headers })
    assert.equal(response.headers.get('Set-Cookie'), null)
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff')
    assert.deepEqual(await response.json(), { guestId })
  }
  await expectError(statusPath, 400, 'invalid_expected_guest', { cookie })
  await expectError(statusPath, 400, 'invalid_expected_guest', { cookie, headers: { 'X-Expected-Guest-Id': 'invalid' } })
  await expectError(statusPath, 409, 'identity_changed', { cookie: other.cookie, headers })
  await expectError(statusPath, 401, 'session_required', { headers: { 'X-Expected-Guest-Id': 'invalid' } })
  for (const method of ['POST', 'DELETE', 'HEAD']) {
    const response = await expectResponse(statusPath, 405, { method, cookie, headers })
    assert.equal(response.headers.get('Allow'), 'GET')
  }
  assert.deepEqual(await state(), before, 'Read-only status must preserve every guest, session and recovery row')
  await fixture('expire-idle', { hash: hash(secretOf(cookie)) })
  const expired = await state()
  await expectError(statusPath, 401, 'session_required', { cookie })
  assert.deepEqual(await state(), expired)
  await expectResponse(sessionPath, 204, { method: 'DELETE', cookie: other.cookie })
  const revoked = await state()
  await expectError(statusPath, 401, 'session_required', { cookie: other.cookie, headers })
  assert.deepEqual(await state(), revoked)
  console.log('Session status passed: expected guest, method, headers, expiry, revocation and zero writes to guest/session/recovery rows.')
}

async function testRecovery(a, b) {
  const first = await issue(a.cookie)
  const beforeRegeneration = await state()
  const firstRow = beforeRegeneration.recovery.find((row) => row.token_hash === hash(first.token))
  assert.equal(firstRow.guest_id, a.guestId)
  assert.equal(firstRow.expires_at - firstRow.created_at, 2 * 86_400)
  assert.equal(first.expiresAt, firstRow.expires_at)
  assert.ok(!JSON.stringify(beforeRegeneration).includes(first.token), 'Raw recovery token stored')
  const expected = { 'X-Expected-Guest-Id': a.guestId }
  for (const method of ['POST', 'DELETE']) {
    await expectError(recoveryPath, 400, 'unexpected_body', { method, cookie: a.cookie, data: {} })
    await expectError(recoveryPath, 400, 'invalid_expected_guest', {
      method, cookie: a.cookie, headers: { 'X-Expected-Guest-Id': 'invalid' },
    })
    await expectError(recoveryPath, 409, 'identity_changed', { method, cookie: b.cookie, headers: expected })
    await expectError(recoveryPath, 401, 'session_required', { method, headers: expected })
  }
  assert.deepEqual(await state(), beforeRegeneration, 'Rejected recovery request changed identity state')
  await withFault('recovery-insert', async () => {
    await expectError(recoveryPath, 500, 'identity_operation_failed', { method: 'POST', cookie: a.cookie })
    assert.deepEqual(await state(), beforeRegeneration, 'Failed regeneration revoked or replaced the active token')
  })
  const second = await issue(a.cookie)
  assert.ok(first.token !== second.token)
  const active = (await state()).recovery.filter((row) =>
    row.guest_id === a.guestId && row.revoked_at === null && row.consumed_at === null)
  assert.deepEqual(active.map((row) => row.token_hash), [hash(second.token)])
  await rejectRecovery(first.token)
  await expectResponse(recoveryPath, 204, { method: 'DELETE', cookie: a.cookie, headers: expected })
  await rejectRecovery(second.token)
  const expired = await issue(a.cookie)
  await fixture('expire-recovery', { hash: hash(expired.token) })
  await rejectRecovery(expired.token)

  let currentCookie = a.cookie
  for (let wave = 1; wave <= 3; wave++) {
    const { token } = await issue(currentCookie)
    const before = await state()
    await expectError(redeemPath, 405, 'method_not_allowed')
    await expectError(redeemPath, 403, 'invalid_origin', { method: 'POST', data: { token }, from: null })
    await expectError(redeemPath, 415, 'json_required', { method: 'POST', body: token })
    await expectError(redeemPath, 400, 'invalid_body', { method: 'POST', data: { token, guestId: b.guestId } })
    await expectError(redeemPath, 413, 'body_too_large', { method: 'POST', body: ' '.repeat(513), headers: { 'Content-Type': 'application/json' } })
    assert.deepEqual(await state(), before, 'Read or invalid request changed recovery state')

    if (wave === 1) {
      await withFault('session-revoke', async () => {
        await expectError(redeemPath, 500, 'identity_operation_failed', { method: 'POST', data: { token }, cookie: b.cookie })
        assert.deepEqual(await state(), before, 'Late recovery fault left a consumed token or partial session')
      })
    }
    const contenders = await Promise.all([0, 1].map(() => send(redeemPath, {
      method: 'POST', data: { token }, cookie: b.cookie, headers: { 'X-Test-Wave': String(wave) },
    })))
    assert.deepEqual(contenders.map(({ status }) => status).sort(), [200, 400])
    for (const response of contenders) {
      assert.equal(response.headers.get('X-Test-Arrivals'), '2')
      assert.equal(response.headers.get('Cache-Control'), 'no-store')
    }
    const winner = contenders.find(({ status }) => status === 200)
    const loser = contenders.find(({ status }) => status === 400)
    assert.deepEqual(await winner.json(), { guestId: a.guestId })
    assert.deepEqual(await loser.json(), { error: { code: 'invalid_recovery' } })
    assert.equal(loser.headers.get('Set-Cookie'), null)
    const next = assertCookie(winner.headers.get('Set-Cookie'), 'splitparty-dev', false, 7 * 86_400)
    const after = await state()
    assert.deepEqual(after.guests, before.guests, 'Recovery changed or merged guest identities')
    assert.equal(after.sessions.length, before.sessions.length + 1)
    assert.equal(sessionRow(after, next).guest_id, a.guestId)
    assert.equal(sessionRow(after, b.cookie).revoked_at, null)
    assert.ok(after.recovery.find((row) => row.token_hash === hash(token)).consumed_at !== null)
    assert.equal(after.sessions.filter((row) => row.guest_id === a.guestId && row.revoked_at === null).length, 1)
    await rejectSession(currentCookie)
    await rejectRecovery(token)
    assert.deepEqual(await (await expectResponse(sessionPath, 200, { cookie: next })).json(), { guestId: a.guestId })
    assert.deepEqual(await (await expectResponse(sessionPath, 200, { cookie: b.cookie })).json(), { guestId: b.guestId })
    currentCookie = next
  }
}

async function start(protocol, port, vars = [], state = storage) {
  origin = `${protocol}://127.0.0.1:${port}`
  serverLog = ''
  if (direct) {
    assert.equal(state, storage, 'Direct mode does not support historical upgrade storage')
    await (await getDirectRuntime()).start(vars)
    const response = await send('/__ready')
    assert.equal(response.status, 200)
    const names = readdirSync(new URL('../../migrations/', import.meta.url)).filter(name => name.endsWith('.sql')).sort()
    assert.deepEqual(await response.json(), names.map(name => ({ name })))
    return
  }
  server = spawn(process.execPath, [wrangler, 'dev', '--config', 'test/identity/wrangler.jsonc',
    '--local', '--persist-to', state, '--ip', '127.0.0.1', '--port', String(port), '--local-protocol', protocol,
    '--inspector-port', '0', ...vars.flatMap((value) => ['--var', value])], {
    ...options, detached: process.platform !== 'win32', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  })
  // Another local Worker can serve the same migrations. Wait for our own listener first.
  let listening = false
  server.on('message', message => {
    let info
    try { info = JSON.parse(message) } catch { return }
    if (info?.event === 'DEV_SERVER_READY') listening = info.ip === '127.0.0.1' && info.port === port
  })
  serverExited = new Promise((resolve) => {
    server.once('error', (error) => { serverLog += error.message })
    server.once('close', resolve)
  })
  for (const stream of [server.stdout, server.stderr]) {
    stream.setEncoding('utf8')
    stream.on('data', (chunk) => { serverLog = (serverLog + chunk).slice(-8_000) })
  }
  // Cold workerd startup can exceed 20 seconds during concurrent local acceptance runs.
  const deadline = Date.now() + 90_000
  while (Date.now() < deadline && server.exitCode === null && server.signalCode === null) {
    if (!listening) {
      await delay(100)
      continue
    }
    const applied = await send('/__ready')
      .then(response => response.ok ? response.json() : null)
      .catch(() => null)
    if (applied !== null) {
      const names = readdirSync(new URL('../../migrations/',import.meta.url)).filter(name => name.endsWith('.sql')).sort()
      assert.deepEqual(applied, names.map(name => ({name})))
      return
    }
    await delay(100)
  }
  throw new Error('Identity Worker or migrated D1 did not start')
}

async function stop() {
  if (server?.pid && server.exitCode === null && server.signalCode === null) {
    if (process.platform === 'win32') {
      spawnSync('taskkill.exe', ['/PID', String(server.pid), '/T', '/F'], { windowsHide: true })
      await serverExited
      return
    }
    process.kill(-server.pid, 'SIGTERM')
    if (await Promise.race([serverExited.then(() => false), delay(2_000, true, { ref: false })])) {
      process.kill(-server.pid, 'SIGKILL')
    }
    await serverExited
  }
}

async function testHistoricalUpgrade() {
  verifySettlementUpgrade()
  await import('./calculator-cutover.mjs')
  const upgradeStorage = join(storage, 'populated-upgrade')
  prepareAllocationUpgrade(upgradeStorage)
  await start('http', 8793, ['ALLOW_LOCAL_HTTP:true'], upgradeStorage)
  await testAllocationUpgrade({ expectResponse, expectError, send })
  await stop()
}

async function testCredentialRetention() {
  const guest = await create()
  const room = await (await expectResponse('/api/rooms', 201, {
    cookie: guest.cookie, method: 'POST', data: { name: 'Credential cleanup fixture', displayName: 'Owner' },
  })).json()
  const evidence = await (await expectResponse('/__fixture', 200, {
    method: 'POST', data: { action: 'credential-cleanup', room: room.room.id },
  })).json()
  console.log('Credential cleanup D1 evidence', JSON.stringify(evidence))
}

async function testGuestRetention() {
  const owner = await create()
  const ownerHash = hash(secretOf(owner.cookie))
  const explicit = { 'X-Session-Activity': 'explicit', 'Sec-Fetch-Site': 'same-origin', 'X-Expected-Guest-Id': owner.guestId }
  const ownerRequest = { cookie: owner.cookie, headers: explicit }
  await fixture('near-absolute', { hash: ownerHash })
  const beforeRotation = await state()
  const original = sessionRow(beforeRotation, owner.cookie)
  const wrongGuest = { 'X-Expected-Guest-Id': globalThis.crypto.randomUUID() }
  await expectError(sessionPath, 409, 'identity_changed', { method: 'POST', cookie: owner.cookie, headers: wrongGuest })
  await expectError(sessionPath, 409, 'identity_changed', { cookie: owner.cookie, headers: { ...explicit, ...wrongGuest } })
  assert.equal((await expectResponse(sessionPath, 200, { cookie: owner.cookie })).headers.get('Set-Cookie'), null)
  assert.deepEqual(await state(), beforeRotation, 'Passive or mismatched requests must not rotate the session')
  await withFault('session-insert', async () => {
    await expectError(sessionPath, 500, 'identity_operation_failed', ownerRequest)
    assert.deepEqual(await state(), beforeRotation)
  })
  const admitted = await expectResponse('/api/rooms', 201, { ...ownerRequest, method: 'POST',
    data: { name: 'Near absolute deadline', displayName: 'Owner' } })
  const { room } = await admitted.json()
  const cookieOf = response => response.headers.get('Set-Cookie')?.split('; ')[0]
  const replacement = cookieOf(admitted)
  assert.ok(replacement && replacement !== owner.cookie, 'Room creation must return a replacement cookie')
  // Retrying with the predecessor can recover the successor, but a rejected admission must not publish its cookie.
  await expectError('/api/rooms', 400, 'invalid_body', {
    ...ownerRequest, method: 'POST', data: { name: 'Invalid', displayName: 'Owner', currency: null },
  })
  // Send the original cookie twice to simulate an unobserved response and a race.
  const retried = await Promise.all(Array.from({ length: 2 }, () => expectResponse(sessionPath, 200, ownerRequest)))
  for (const response of retried) {
    assert.ok(cookieOf(response) === replacement, 'Retries did not reproduce the same replacement')
    assert.deepEqual(await response.json(), { guestId: owner.guestId })
  }
  const after = await state()
  assert.deepEqual(sessionRow(after, owner.cookie), original)
  const next = sessionRow(after, replacement)
  assert.equal(next.guest_id, owner.guestId)
  assert.equal(next.idle_expires_at - next.created_at, 2 * 86400)
  assert.equal(next.absolute_expires_at - next.created_at, 7 * 86400)
  await fixture('expire-absolute', { hash: ownerHash })
  await rejectSession(owner.cookie)
  await expectResponse('/api/rooms/' + room.id, 200, { cookie: replacement, headers: explicit })
  await expectResponse(sessionPath, 204, { method: 'DELETE', cookie: replacement })
  await rejectSession(replacement)

  // Losing the rotation receipt leaves the predecessor in the browser. Either cookie must end both sessions.
  for (const logoutWith of ['predecessor', 'successor']) {
    const { cookie: predecessor } = await create()
    await fixture('near-absolute', { hash: hash(secretOf(predecessor)) })
    const successor = cookieOf(await expectResponse(sessionPath, 200, { method: 'POST', cookie: predecessor }))
    assert.ok(successor && successor !== predecessor, 'Session POST should rotate a near-expiry cookie')
    await expectResponse(sessionPath, 200, { cookie: predecessor })
    await expectResponse(sessionPath, 200, { cookie: successor })
    const cookie = logoutWith === 'predecessor' ? predecessor : successor
    await expectResponse(sessionPath, 204, { method: 'DELETE', cookie })
    await rejectSession(predecessor)
    await rejectSession(successor)
  }

  const legacy = await create()
  const legacyHash = hash(secretOf(legacy.cookie))
  const existingRoom = await (await expectResponse('/api/rooms', 201, { cookie: legacy.cookie, method: 'POST',
    data: { name: 'Existing room at cutover', displayName: 'Legacy owner' } })).json()
  const oldLink = await issue(legacy.cookie)
  await fixture('retention-old-session', { hash: legacyHash })
  await fixture('retention-old-recovery', { hash: hash(oldLink.token) })
  const oldOptions = { cookie: legacy.cookie, headers: { ...explicit, 'X-Expected-Guest-Id': legacy.guestId } }
  await expectResponse('/api/rooms/' + existingRoom.room.id, 200, { cookie: legacy.cookie })
  const migrated = await Promise.all(Array.from({ length: 2 }, () => expectResponse(sessionPath, 200, oldOptions)))
  const renewed = cookieOf(migrated[0])
  assert.ok(renewed && renewed !== legacy.cookie && renewed === cookieOf(migrated[1]), 'Concurrent cutover rotation diverged')
  const unrotated = await create()
  await fixture('retention-old-session', { hash: hash(secretOf(unrotated.cookie)) })
  await fixture('retention-window-ended')
  await rejectSession(unrotated.cookie)
  await rejectSession(legacy.cookie)
  await rejectRecovery(oldLink.token)
  await expectResponse('/api/rooms/' + existingRoom.room.id, 200, { cookie: renewed })

  const cleanupResponse = await send('/__fixture', {
    method: 'POST', data: { action: 'guest-cleanup', room: existingRoom.room.id },
  })
  const cleanupBody = await cleanupResponse.text()
  assert.equal(cleanupResponse.status, 200, cleanupBody)
  const cleanup = JSON.parse(cleanupBody)
  console.log('Guest retention local D1 evidence', JSON.stringify(cleanup))
}

async function runBeta() {
  for (const action of ['apply', 'apply', 'list']) {
    await migrate(action, action === 'apply' ? 120_000 : 40_000)
  }
  await start('http', 8793)
  await expectError(sessionPath, 403, 'https_required', { method: 'POST' })
  await expectError(statusPath, 403, 'https_required')
  await stop()
  await start('http', 8793, ['ALLOW_LOCAL_HTTP:true'])
  const a = await testSessions()
  const b = await create()
  assert.notEqual(a.guestId, b.guestId)
  await testExpiryAndLogout()
  await testRecovery(a, b)
  await testSessionStatus(await create())
  await testSessionActivity(a)
  await testProfileAccess({ create, send, expectResponse, expectError, fixture, state })
  await testRooms({ create, expectResponse, expectError, send, origin })
  await testExpenses({ create, expectResponse, expectError, send })
  await testSettlements({ create, expectResponse, expectError, send })
  await testCalculator({ create, expectResponse, expectError, send })
  await testLifecycle({ create, expectResponse, send })
  await testCapacity({ create, expectResponse, expectError, send })
  await stop()
  await start('https', 8794, ['SESSION_IDLE_SECONDS:111', 'SESSION_ABSOLUTE_SECONDS:222', 'RECOVERY_TTL_SECONDS:333'])
  const secure = await create(a.cookie, true, 222)
  assert.notEqual(secure.guestId, a.guestId)
  const secureSession = sessionRow(await state(), secure.cookie)
  const statusOptions = { cookie: secure.cookie, headers: { 'X-Expected-Guest-Id': secure.guestId } }
  assert.deepEqual(await (await expectResponse(statusPath, 200, statusOptions)).json(), { guestId: secure.guestId })
  await expectError(statusPath, 400, 'unexpected_body', {
    ...statusOptions, body: 'x', headers: { ...statusOptions.headers, 'Content-Length': '1' },
  })
  assert.equal(secureSession.idle_expires_at - secureSession.created_at, 111)
  assert.equal(secureSession.absolute_expires_at - secureSession.created_at, 222)
  const secureRecovery = await issue(secure.cookie)
  const secureCredential = (await state()).recovery.find((row) => row.token_hash === hash(secureRecovery.token))
  assert.equal(secureCredential.expires_at - secureCredential.created_at, 333)
  const redeemed = await expectResponse(redeemPath, 200, { method: 'POST', data: { token: secureRecovery.token } })
  assert.deepEqual(await redeemed.json(), { guestId: secure.guestId })
  const rotated = assertCookie(redeemed.headers.get('Set-Cookie'), '__Host-splitparty', true, 222)
  const loggedOut = await expectResponse(sessionPath, 204, { method: 'DELETE', cookie: rotated })
  assertCookie(loggedOut.headers.get('Set-Cookie'), '__Host-splitparty', true, 0)
  await rejectSession(rotated)
  await stop()
  await start('http', 8793, ['ALLOW_LOCAL_HTTP:true', 'ROOM_DAILY_CREATION_LIMIT:5'])
  // Prior suites created independent fixtures. Exercise a fresh UTC bucket with the beta limit.
  await fixture('capacity-previous-day')
  for (let i = 0; i < 4; i++) {
    const guest = await create()
    await expectResponse('/api/rooms', 201, { cookie: guest.cookie, method: 'POST', data: { name: 'Admission', displayName: 'Owner' } })
  }
  await testAdmission({ create, send, expectResponse }, 5)
  console.log(direct
    ? 'Identity D1 integration passed via direct workerd transport: 3 two-request races, 3 atomic fault probes, HTTP/HTTPS URL cookie policy. CLI startup and real TLS were not tested.'
    : 'Identity D1 integration passed: 3 two-request races, 3 atomic fault probes, real HTTP and HTTPS cookie policy.')
}

try {
  const budgetOutput = process.argv.find((arg) => arg.startsWith('--budget-output='))?.slice('--budget-output='.length)
  const attemptOutput = process.argv.find((arg) => arg.startsWith('--attempt-output='))?.slice('--attempt-output='.length)
  const referenceOutput = process.argv.find(arg => arg.startsWith('--reference-output='))?.slice('--reference-output='.length)
  const lifecycleOnly = process.argv.includes('--lifecycle-only')
  if (process.argv.includes('--guest-retention-only')) {
    await migrate('apply', 60_000)
    await start('http', 8797, ['ALLOW_LOCAL_HTTP:true'])
    await testGuestRetention()
  } else if (process.argv.includes('--credential-cleanup-only')) {
    await migrate('apply', 60_000)
    await start('http', 8798, ['ALLOW_LOCAL_HTTP:true'])
    await testCredentialRetention()
  } else if (process.argv.includes('--legacy-upgrade-only')) {
    assert.equal(direct, false, '--direct cannot be combined with --legacy-upgrade-only')
    await testHistoricalUpgrade()
  } else if (referenceOutput || budgetOutput || attemptOutput || lifecycleOnly || process.argv.includes('--capacity-only') || process.argv.includes('--calculator-only')) {
    await migrate('apply', budgetOutput ? 180_000 : 60_000)
    if (referenceOutput) {
      await start('http',Number(process.env.SPLITPARTY_BENCHMARK_PORT ?? 8845),['ALLOW_LOCAL_HTTP:true'])
      writeFileSync(referenceOutput,JSON.stringify(await measureReferenceVisibility({send,expectResponse}, process.argv.includes('--without-reference-index'))))
    } else if (lifecycleOnly) {
      await start('http',8798,['ALLOW_LOCAL_HTTP:true'])
      await testLifecycle({create,expectResponse,send})
    } else if (process.argv.includes('--calculator-only')) {
      await start('http',8798,['ALLOW_LOCAL_HTTP:true'])
      await testCalculator({create,expectResponse,expectError,send})
    } else if (attemptOutput) {
      await start('http', 8795, ['ALLOW_LOCAL_HTTP:true', 'ROOM_DAILY_CREATION_LIMIT:2'])
      const measures = await measureAttemptBudget({send,expectResponse})
      const utcReplay = await replayUtcCohorts({create,expectResponse})
      writeFileSync(attemptOutput,JSON.stringify({...measures,utcReplay}))
      console.log('Attempt bucket: final-slot race, pre-handler refusal, reset and late request passed.')
    } else if (budgetOutput) {
      const smallFixtures = process.argv.includes('--small-fixtures')
      const port = Number(process.env.SPLITPARTY_BENCHMARK_PORT ?? (smallFixtures ? 8797 : 8799))
      await start('http', port, ['ALLOW_LOCAL_HTTP:true'])
      const results = []
      await measureRoomBudgets({send,expectResponse}, (report) => {
        results.push(report)
        writeFileSync(budgetOutput,JSON.stringify(results))
        console.log('Completed quota experiment',report.config.name,report.visits)
      }, smallFixtures)
    } else {
      await start('http', 8798, ['ALLOW_LOCAL_HTTP:true'])
      await testCapacity({ create, expectResponse, expectError, send })
      const counters = await (await expectResponse('/__fixture', 200, { method: 'POST', data: { action: 'capacity-admission' } })).json()
      const limit = counters.at(-1).successful_creations + 1
      await stop()
      await start('http', 8798, ['ALLOW_LOCAL_HTTP:true', 'ROOM_DAILY_CREATION_LIMIT:' + limit])
      await testAdmission({ create, send, expectResponse }, limit)
    }
  } else {
    await runBeta()
  }
} catch (error) {
  console.error(serverLog)
  throw error
} finally {
  await stop()
  await directRuntime?.dispose()
  await rm(storage, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
}
