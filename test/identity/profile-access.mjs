import assert from 'node:assert/strict'
import console from 'node:console'
import { createHash } from 'node:crypto'
import { URL } from 'node:url'

const root = '/api/profile-access'
const previewRoute = root + '/preview'
const redeemRoute = root + '/redeem'
const statusRoute = root + '/status'
const anonymous = { kind: 'anonymous' }
const token = (link) => new URL(link.url).hash.slice(1)
const digest = (value) => createHash('sha256').update(value).digest('hex')
const cookieHash = (cookie) => digest(cookie.split('=')[1])
const actor = (who, headers) => ({ cookie: who.cookie, headers: { 'X-Expected-Guest-Id': who.guestId, ...headers } })
const issueOptions = (who, purpose, headers) => ({ ...actor(who, headers), method: 'POST', data: { purpose } })
const revokeOptions = (who, credentialId) => ({ ...actor(who), method: 'DELETE', data: { credentialId } })
const statusOptions = (who, link) => actor(who, { 'X-Profile-Access-Credential-Id': link.credentialId })
const redemption = (link, receiver = anonymous, cookie, headers) =>
  ({ method: 'POST', cookie, data: { token: token(link), receiver }, headers })

export function accessClient(expectResponse) {
  async function issue(who, purpose) {
    const result = await expectResponse(root, 201, issueOptions(who, purpose))
    const link = await result.json()
    const url = new URL(link.url)
    assert.equal(url.pathname, purpose === 'connect' ? '/connect' : '/recover')
    assert.equal(url.search, '')
    assert.match(token(link), /^[A-Za-z0-9_-]{43}$/)
    return link
  }

  async function connect(who) {
    const link = await issue(who, 'connect')
    const result = await expectResponse(redeemRoute, 200, redemption(link))
    return sessionFrom(result, who, 'connect')
  }
  return { issue, connect }
}

async function sessionFrom(response, who, purpose) {
  assert.deepEqual(await response.json(), { guestId: who.guestId, purpose })
  const header = response.headers.get('Set-Cookie')
  assert.match(header, /^splitparty-dev=[A-Za-z0-9_-]{43}; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax$/)
  return { guestId: who.guestId, cookie: header.split(';')[0] }
}

export async function testProfileAccess({ create, send, expectResponse, expectError, fixture, state }) {
  const [owner, other, unrelated] = await Promise.all([create(), create(), create()])
  const { issue: mint } = accessClient(expectResponse)
  const endMinute = (guest) => fixture('end-profile-access-minute', { id: guest.guestId })
  const issue = async (guest, purpose) => { await endMinute(guest); return mint(guest, purpose) }
  const preview = async (link, who) => (await expectResponse(previewRoute, 200, {
    method: 'POST', cookie: who?.cookie, data: { token: token(link) },
  })).json()
  const count = async (who, activeSessions) => {
    const { retryAfter, ...counts } = await (await expectResponse(root, 200, actor(who))).json()
    assert.deepEqual(counts, { activeSessions, maxActiveSessions: 2 })
    assert.deepEqual(Object.keys(retryAfter).sort(), ['connect', 'transfer'])
    assert.ok(Object.values(retryAfter).every((seconds) => seconds >= 0 && seconds <= 60))
  }
  const status = async (who, link, state) =>
    assert.deepEqual(await (await expectResponse(statusRoute, 200, statusOptions(who, link))).json(), { state })
  const revoke = (who, credentialId) => expectResponse(root, 204, revokeOptions(who, credentialId))
  const conflict = (link, code, receiver, cookie) => expectError(redeemRoute, 409, code, redemption(link, receiver, cookie))
  const browserSession = async (who) =>
    assert.deepEqual(await (await expectResponse('/api/session/status', 200, actor(who))).json(), { guestId: who.guestId })
  const race = async (path, requests) => {
    const replies = await Promise.all(requests.map((options) => send(path, options)))
    assert.ok(replies.every((r) => r.headers.get('X-Test-Arrivals') === '2'))
    return replies
  }

  const before = await state()
  await count(owner, 1)
  assert.deepEqual(await state(), before)
  await expectError(root, 403, 'invalid_origin', { ...issueOptions(owner, 'connect'), from: 'https://other.example' })
  await expectError(root, 409, 'identity_changed', issueOptions({ ...owner, guestId: unrelated.guestId }, 'connect'))
  await expectError(root, 400, 'invalid_expected_guest', { cookie: owner.cookie })
  await expectError(statusRoute, 400, 'invalid_credential_id', actor(owner))
  await expectError(root, 400, 'invalid_body', { ...issueOptions(owner, 'connect'), data: { purpose: 'connect', extra: true } })
  await expectError(root, 400, 'invalid_body', revokeOptions(owner, 'invalid'))
  assert.deepEqual(await state(), before)
  const link = await issue(owner, 'connect')
  assert.equal((await state()).recovery.find((row) => row.credential_id === link.credentialId).token_hash,
    digest('splitparty:profile-connect:v1:' + token(link)))
  await expectError('/api/recovery/redeem', 400, 'invalid_recovery', { method: 'POST', data: { token: token(link) } })
  const alongside = await mint(owner, 'transfer')
  const issued = await state()
  const row = issued.recovery.find((entry) => entry.credential_id === link.credentialId)
  assert.equal(row.expires_at - row.created_at, 60)
  const throttled = await expectResponse(root, 429, issueOptions(owner, 'connect'))
  assert.equal((await throttled.json()).error.code, 'profile_access_cooldown')
  assert.ok(Number(throttled.headers.get('Retry-After')) > 0)
  // A zero-row revocation is idempotent only for a verified actor.
  await revoke(other, link.credentialId)
  await expectError(root, 409, 'identity_changed', revokeOptions({ ...owner, guestId: other.guestId }, link.credentialId))
  await status(owner, link, 'pending')
  await expectError(statusRoute, 404, 'credential_unavailable', statusOptions(other, link))
  await expectError(statusRoute, 409, 'identity_changed', statusOptions({ ...owner, guestId: other.guestId }, link))
  await expectError(statusRoute, 401, 'session_required', { headers: statusOptions(owner, link).headers })
  assert.deepEqual(await preview(link), { purpose: 'connect', receiver: anonymous })
  const own = await preview(link, owner)
  const foreign = await preview(link, other)
  assert.equal(own.receiver.kind, 'same-profile')
  assert.equal(foreign.receiver.kind, 'other-profile')
  assert.deepEqual(Object.keys(foreign).sort(), ['purpose', 'receiver'])
  // The proof binds both the receiving session and this specific link.
  const expectedProof = digest('splitparty:access-receiver:v1:' + token(link) + ':' + cookieHash(other.cookie))
  assert.ok(foreign.receiver.proof === expectedProof, 'Preview must bind the link to the receiver cookie')
  await conflict(alongside, 'receiver_changed', foreign.receiver, other.cookie)
  await conflict(link, 'receiver_changed', foreign.receiver)
  await expectError(redeemRoute, 400, 'invalid_body', redemption(link, { kind: 'other-profile' }, other.cookie))
  await expectError(previewRoute, 400, 'invalid_body', redemption(link))
  await conflict(link, 'already_connected', own.receiver, owner.cookie)
  await conflict(link, 'receiver_changed', foreign.receiver, unrelated.cookie)
  await conflict(link, 'receiver_changed', anonymous, other.cookie)
  await expectError(redeemRoute, 400, 'invalid_body', {
    ...redemption(link), data: { ...redemption(link).data, purpose: 'transfer' },
  })
  assert.deepEqual(await state(), issued)

  await fixture('fault', { fault: 'session-insert' })
  try {
    await expectError(redeemRoute, 500, 'identity_operation_failed', redemption(link))
    assert.deepEqual(await state(), issued)
  } finally { await fixture('clear') }
  const connectReplies = await race(redeemRoute, [
    redemption(link, foreign.receiver, other.cookie, { 'X-Test-Wave': 'access-last-slot' }),
    redemption(link, anonymous, undefined, { 'X-Test-Wave': 'access-last-slot' }),
  ])
  assert.deepEqual(connectReplies.map((r) => r.status).sort(), [200, 400])
  const second = await sessionFrom(connectReplies.find((r) => r.status === 200), owner, 'connect')
  assert.notEqual(second.cookie, owner.cookie)
  await count(second, 2)
  const connected = await state()
  await expectError(root, 429, 'profile_access_cooldown', issueOptions(second, 'transfer'))
  await status(owner, link, 'consumed')
  await expectError(statusRoute, 404, 'credential_unavailable', statusOptions(second, link))
  await browserSession(other)
  await browserSession(owner)
  assert.deepEqual(await state(), connected)
  assert.deepEqual(connected.guests, before.guests)

  const outstanding = alongside
  const atCapacity = await state()
  await expectError(root, 409, 'active_session_limit', issueOptions(owner, 'connect'))
  assert.deepEqual(await state(), atCapacity)
  assert.equal((await preview(outstanding)).purpose, 'transfer')
  await fixture('fault', { fault: 'session-revoke' })
  try {
    await expectError(redeemRoute, 500, 'identity_operation_failed', redemption(outstanding))
    assert.deepEqual(await state(), atCapacity)
  } finally { await fixture('clear') }
  const rotated = await sessionFrom(await expectResponse(redeemRoute, 200, redemption(outstanding)), owner, 'transfer')
  await count(rotated, 1)
  await expectError(statusRoute, 401, 'session_required', statusOptions(owner, link))
  await expectError(root, 401, 'session_required', revokeOptions(owner, link.credentialId))
  await expectError('/api/session/status', 401, 'session_required', actor(second))
  await browserSession(other)

  const stale = await issue(rotated, 'connect')
  const fixtureHash = digest('synthetic second session')
  await fixture('another-active-session', { hash: fixtureHash, id: owner.guestId })
  const capped = await state()
  await conflict(stale, 'active_session_limit')
  assert.deepEqual(await state(), capped)
  await status(rotated, stale, 'pending')
  const over = digest('synthetic over-cap session')
  await fixture('another-active-session', { hash: over, id: owner.guestId })
  await count(rotated, 3)
  await fixture('expire-idle', { hash: fixtureHash })
  await conflict(stale, 'active_session_limit')
  await fixture('expire-absolute', { hash: over })
  const newSecond = await sessionFrom(await expectResponse(redeemRoute, 200, redemption(stale)), rotated, 'connect')
  await status(rotated, stale, 'consumed')
  await expectResponse('/api/session', 204, { method: 'DELETE', cookie: newSecond.cookie })
  await count(rotated, 1)

  await endMinute(rotated)
  const winning = await race(root, [
    issueOptions(rotated, 'connect', { 'X-Test-Wave': 'access-issuance' }),
    issueOptions(rotated, 'connect', { 'X-Test-Wave': 'access-issuance' }),
  ])
  assert.deepEqual(winning.map((r) => r.status).sort(), [201, 429])
  const current = await winning.find((r) => r.status === 201).json()
  await revoke(rotated, stale.credentialId)
  await status(rotated, current, 'pending')
  const formerlyLive = await preview(current, other)
  await fixture('expire-absolute', { hash: cookieHash(other.cookie) })
  await conflict(current, 'receiver_changed', formerlyLive.receiver, other.cookie)
  await revoke(rotated, current.credentialId)
  await status(rotated, current, 'revoked')
  const expires = await issue(rotated, 'connect')
  await fixture('overlong-profile-access', { hash: digest('splitparty:profile-connect:v1:' + token(expires)) })
  await status(rotated, expires, 'expired')
  await expectError(redeemRoute, 400, 'invalid_recovery', redemption(expires))

  const competing = await issue(rotated, 'connect')
  const [redeemed, revoked] = await Promise.all([
    send(redeemRoute, redemption(competing, anonymous, undefined, { 'X-Test-Wave': 'access-revoke-race' })),
    send(root, { ...actor(rotated, { 'X-Test-Wave': 'access-revoke-race' }), method: 'DELETE',
      data: { credentialId: competing.credentialId } }),
  ])
  assert.equal(redeemed.headers.get('X-Test-Arrivals'), '2')
  assert.equal(revoked.headers.get('X-Test-Arrivals'), '2')
  assert.equal(revoked.status, 204)
  if (redeemed.status === 200) {
    await status(rotated, competing, 'consumed')
    const concurrent = await sessionFrom(redeemed, rotated, 'connect')
    await expectResponse('/api/session', 204, { method: 'DELETE', cookie: concurrent.cookie })
  } else {
    assert.equal(redeemed.status, 400)
    await status(rotated, competing, 'revoked')
  }
  const previousConnect = await issue(rotated, 'connect')
  const concurrentTransfer = await mint(rotated, 'transfer')
  await status(rotated, previousConnect, 'pending')
  assert.equal((await preview(concurrentTransfer)).purpose, 'transfer')
  await expectError(root, 429, 'profile_access_cooldown', issueOptions(rotated, 'transfer'))
  await expectError(root, 429, 'profile_access_cooldown', issueOptions(rotated, 'connect'))
  const beforeTransferFault = await state()
  await fixture('fault', { fault: 'session-revoke' })
  try {
    await expectError(redeemRoute, 500, 'identity_operation_failed', redemption(concurrentTransfer))
    assert.deepEqual(await state(), beforeTransferFault)
  } finally { await fixture('clear') }
  // The trigger applies through both redemption endpoints, including transfer-only clients.
  const rotation = await expectResponse('/api/recovery/redeem', 200, {
    method: 'POST', data: { token: token(concurrentTransfer) },
  })
  assert.deepEqual(await rotation.json(), { guestId: rotated.guestId })
  const latest = { guestId: rotated.guestId, cookie: rotation.headers.get('Set-Cookie').split(';')[0] }
  await expectError(redeemRoute, 400, 'invalid_recovery', redemption(previousConnect))

  const metrics = []
  const beforeRead = await state()
  for (const [path, statusCode, options] of [[root, 200, actor(latest)], [statusRoute, 404, statusOptions(latest, expires)],
    ['/api/session/status', 200, actor(latest)]]) {
    const measured = await expectResponse(path, statusCode, { ...options, headers: { ...options.headers, 'X-Test-Access-Metrics': '1' } })
    const [statements, rowsRead, rowsWritten] = measured.headers.get('X-Test-Access-Metrics').split(',').map(Number)
    assert.equal(statements, 1)
    assert.equal(rowsWritten, 0)
    metrics.push([path, rowsRead, rowsWritten])
  }
  assert.deepEqual(await state(), beforeRead)
  console.log('Profile access local D1 sample (path, rows read, rows written):', JSON.stringify(metrics))

  const oldClientLink = await issue(latest, 'connect')
  await expectResponse('/api/recovery', 201, { method: 'POST', cookie: latest.cookie })
  await status(latest, oldClientLink, 'replaced')
  await endMinute(latest)
  const beforeIssueFault = await state()
  await fixture('fault', { fault: 'recovery-insert' })
  try {
    await expectError(root, 500, 'identity_operation_failed', issueOptions(latest, 'connect'))
    assert.deepEqual(await state(), beforeIssueFault)
  } finally { await fixture('clear') }

  const connectToRevoke = await mint(latest, 'connect')
  const transfer = await mint(latest, 'transfer')
  await revoke(latest, null)
  await revoke(latest, null)
  await status(latest, connectToRevoke, 'revoked')
  await expectError(previewRoute, 400, 'invalid_recovery', { method: 'POST', data: { token: token(transfer) } })

  const newOwner = await create()
  const [newConnect, newTransfer] = await Promise.all([mint(newOwner, 'connect'), mint(newOwner, 'transfer')])
  const [connectRace, transferRace] = await race(redeemRoute, [
    redemption(newConnect, anonymous, undefined, { 'X-Test-Wave': 'connect-versus-transfer' }),
    redemption(newTransfer, anonymous, undefined, { 'X-Test-Wave': 'connect-versus-transfer' }),
  ])
  assert.equal(transferRace.status, 200)
  await count(await sessionFrom(transferRace, newOwner, 'transfer'), 1)
  if (connectRace.status === 200) {
    const displaced = await sessionFrom(connectRace, newOwner, 'connect')
    await expectError('/api/session/status', 401, 'session_required', actor(displaced))
  } else {
    assert.equal(connectRace.status, 400)
  }
  console.log('Profile access: read-only scoped statuses, preview/cookie preconditions, same-profile no-op, cap, parallel claims/issuance, expiry, old API behavior and rollback passed.')
}
