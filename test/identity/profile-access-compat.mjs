import assert from 'node:assert/strict'
import console from 'node:console'
import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'
import { resolve } from 'node:path'
import process from 'node:process'
import { URL } from 'node:url'
import { build } from 'esbuild'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'

const baseline = process.argv[2]
assert.ok(baseline, 'Provide the directory containing worker/ and domain/ from the pinned baseline archive')
const origin = 'http://127.0.0.1'
const access = '/api/profile-access'
const recovery = '/api/recovery'
const session = '/api/session'
const bearer = (url) => new URL(url).hash.slice(1)
const digest = (token) => createHash('sha256').update(token).digest('hex')
const workers = await Promise.all([['baseline', baseline], ['current', '.']].map(async ([name, directory]) => {
  const { outputFiles } = await build({
    entryPoints: [resolve(directory, 'worker/index.ts')], bundle: true, write: false, format: 'esm', target: 'es2022',
  })
  return { name, modules: true, script: outputFiles[0].text, compatibilityDate: '2026-11-23',
    bindings: { ALLOW_LOCAL_HTTP: 'true' }, d1Databases: { DB: 'profile-access-0011-compatibility' } }
}))
const mf = new Miniflare(convertV4MiniflareOptions({ workers }))

try {
  const db = await mf.getD1Database('DB', 'current')
  const migrations = (await readdir('migrations')).filter((file) => /^00(0[1-9]|1[01])_.*\.sql$/.test(file)).sort()
  assert.equal(migrations.length, 11)
  assert.equal(migrations.at(-1), '0011_profile_access_modes.sql')
  for (const migration of migrations) {
    const sql = await readFile(resolve('migrations', migration), 'utf8')
    await db.batch(unstable_splitSqlQuery(sql).map((statement) => db.prepare(statement)))
  }
  const old = await mf.getWorker('baseline')
  const modern = await mf.getWorker('current')
  async function send(worker, path, expected, method = 'GET', data, auth) {
    const headers = { Origin: origin, ...(auth && { Cookie: auth.cookie, 'X-Expected-Guest-Id': auth.guestId }) }
    if (data) headers['Content-Type'] = 'application/json'
    const response = await worker.fetch(origin + path, { method, headers, body: data && JSON.stringify(data) })
    assert.equal(response.status, expected, method + ' ' + path)
    const payload = expected === 204 ? {} : await response.json()
    return { ...payload, cookie: response.headers.get('Set-Cookie')?.split(';')[0] }
  }
  const state = async () => (await db.batch([
    db.prepare('SELECT * FROM guests ORDER BY id'),
    db.prepare('SELECT * FROM guest_sessions ORDER BY token_hash'),
    db.prepare('SELECT * FROM recovery_tokens ORDER BY token_hash'),
  ])).map((result) => result.results)
  const credentials = async (guest) => (await db.prepare(
    'SELECT * FROM recovery_tokens WHERE guest_id = ? ORDER BY token_hash',
  ).bind(guest.guestId).all()).results
  const modernLink = (guest, purpose) => send(modern, access, 201, 'POST', { purpose }, guest)
  const legacyLink = (guest) => send(old, recovery, 201, 'POST', undefined, guest)
  const claim = (url) => ({ token: bearer(url), receiver: { kind: 'anonymous' } })
  const sessionGuest = async (worker, who) => (await send(worker, session, 200, 'GET', undefined, who)).guestId

  const owner = await send(old, session, 201, 'POST')
  const other = await send(old, session, 201, 'POST')
  const connect = await modernLink(owner, 'connect')
  const beforeRejection = await state()
  const rejected = await send(old, recovery + '/redeem', 400, 'POST', { token: bearer(connect.url) })
  assert.equal(rejected.cookie, undefined)
  await send(old, access + '/preview', 404, 'POST', { token: bearer(connect.url) })
  assert.deepEqual(await state(), beforeRejection)
  const second = await send(modern, access + '/redeem', 200, 'POST', claim(connect.url))
  assert.equal(second.guestId, owner.guestId)
  assert.notEqual(second.cookie, owner.cookie)
  assert.equal(await sessionGuest(old, owner), owner.guestId)
  assert.equal(await sessionGuest(old, second), owner.guestId)
  const atCap = await state()
  const denied = await send(modern, access, 409, 'POST', { purpose: 'connect' }, owner)
  assert.equal(denied.error.code, 'active_session_limit')
  assert.deepEqual(await state(), atCap)

  const rotating = await send(old, session, 201, 'POST')
  const transfer = await legacyLink(rotating)
  const legacyToken = bearer(transfer.recoveryUrl)
  const pending = await modernLink(rotating, 'connect')
  const rows = await credentials(rotating)
  const legacy = rows.find(({ token_hash }) => token_hash === digest(legacyToken))
  const modernRow = rows.find(({ credential_id }) => credential_id === pending.credentialId)
  assert.equal(legacy.purpose, 'transfer')
  assert.equal(legacy.credential_id, null)
  assert.equal(legacy.expires_at - legacy.created_at, 90 * 86_400)
  assert.equal(modernRow.expires_at - modernRow.created_at, 60)
  const availability = await send(modern, access, 200, 'GET', undefined, rotating)
  assert.equal(availability.retryAfter.transfer, 0)
  assert.ok(availability.retryAfter.connect > 0 && availability.retryAfter.connect <= 60)
  const beforeFailedRotation = await state()
  await db.prepare(`CREATE TRIGGER compat_fail_session_revocation BEFORE UPDATE OF revoked_at ON guest_sessions
    BEGIN SELECT RAISE(ABORT, 'fixture failure'); END`).run()
  const failedRotation = await send(old, recovery + '/redeem', 500, 'POST', { token: legacyToken })
  assert.equal(failedRotation.cookie, undefined)
  assert.deepEqual(await state(), beforeFailedRotation)
  await db.prepare('DROP TRIGGER compat_fail_session_revocation').run()
  const restored = await send(old, recovery + '/redeem', 200, 'POST', { token: legacyToken })
  assert.equal(restored.guestId, rotating.guestId)
  const afterRotation = await credentials(rotating)
  assert.ok(afterRotation.find(({ token_hash }) => token_hash === legacy.token_hash).consumed_at)
  const invalidated = afterRotation.find(({ credential_id }) => credential_id === pending.credentialId)
  assert.ok(invalidated.revoked_at)
  assert.equal(invalidated.revoked_reason, 'revoked')
  const beforeStaleRedeem = await state()
  await send(modern, access + '/redeem', 400, 'POST', claim(pending.url))
  assert.deepEqual(await state(), beforeStaleRedeem)
  await send(old, session, 401, 'GET', undefined, rotating)
  assert.equal(await sessionGuest(modern, restored), rotating.guestId)

  const replacing = await send(old, session, 201, 'POST')
  const issuedConnect = await modernLink(replacing, 'connect')
  const issuedTransfer = await modernLink(replacing, 'transfer')
  const replacement = await legacyLink(replacing)
  const replaced = await credentials(replacing)
  for (const issued of [issuedConnect, issuedTransfer]) {
    assert.ok(replaced.find(({ credential_id }) => credential_id === issued.credentialId).revoked_at)
    await send(modern, access + '/preview', 400, 'POST', { token: bearer(issued.url) })
  }
  const staleCooldown = await state()
  await send(modern, access, 429, 'POST', { purpose: 'transfer' }, replacing)
  assert.deepEqual(await state(), staleCooldown)
  assert.equal((await send(modern, access + '/preview', 200, 'POST', { token: bearer(replacement.recoveryUrl) })).purpose, 'transfer')
  const confirmedLegacy = await send(modern, access + '/redeem', 200, 'POST', claim(replacement.recoveryUrl))
  assert.equal(confirmedLegacy.guestId, replacing.guestId)
  assert.equal(confirmedLegacy.purpose, 'transfer')
  await send(old, session, 401, 'GET', undefined, replacing)
  const revoking = await send(old, session, 201, 'POST')
  const revokedConnect = await modernLink(revoking, 'connect')
  const revokedTransfer = await modernLink(revoking, 'transfer')
  await send(old, recovery, 204, 'DELETE', undefined, revoking)
  const revoked = await credentials(revoking)
  assert.equal(revoked.length, 2)
  assert.ok(revoked.every(({ revoked_at }) => revoked_at !== null))
  for (const issued of [revokedConnect, revokedTransfer]) {
    await send(modern, access + '/preview', 400, 'POST', { token: bearer(issued.url) })
  }
  assert.equal((await send(modern, access, 200, 'GET', undefined, revoking)).activeSessions, 1)
  assert.equal(await sessionGuest(old, owner), owner.guestId)
  assert.equal(await sessionGuest(old, second), owner.guestId)
  assert.equal(await sessionGuest(modern, other), other.guestId)
  console.log('PASS: baseline and current Worker on disposable D1 (0001–0011). Connect hash rejected without writes, existing sessions survive, legacy transfer atomically revokes pending connect, and legacy issue/revoke and cooldown boundaries verified.')
} finally {
  await mf.dispose()
}
