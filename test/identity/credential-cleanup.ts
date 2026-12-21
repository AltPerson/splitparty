import { cleanupExpiredCredentials } from '../../worker/cleanup/credential-cleanup'
import type { WorkerEnv } from '../../worker/environment'
import { accessOptions, accessStatus, identifyGuest, previewAccess, redeemRecovery } from '../../worker/identity/guest-store'
import worker from '../../worker/index'

const hash = (label: string) => label.padEnd(64, '0')
const day = 86400

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

export async function testCredentialCleanup(env: WorkerEnv, room: string) {
  const db = env.DB
  const now = await db.prepare('SELECT unixepoch() AS now').first<number>('now')
  check(now, 'Missing database clock')
  const cutoff = now - day
  const guest = 'credential-cleanup-fixture'
  const session = (label: string, idle: number, absolute = now + day, revoked: number | null = null) => db.prepare(`
    INSERT INTO guest_sessions (token_hash, guest_id, created_at, idle_expires_at, absolute_expires_at, revoked_at)
    VALUES (?, ?, ?, ?, ?, ?)`).bind(hash(label), guest, now - 100 * day, idle, absolute, revoked)
  const credential = (label: string, created: number, expires: number, options: {
    profile?: 'connect' | 'transfer'; revoked?: number; reason?: 'revoked' | 'replaced'; consumed?: number; owner?: string
  } = {}) => db.prepare(`INSERT INTO recovery_tokens
    (token_hash, guest_id, created_at, expires_at, revoked_at, revoked_reason, consumed_at, claim_hash, purpose, credential_id, issuer_hash)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(hash(label), options.owner ?? guest, created, expires, options.revoked ?? null,
    options.reason ?? null, options.consumed ?? null, options.consumed === undefined ? null : hash('claim-' + label),
    options.profile ?? 'transfer', options.profile ? label.padEnd(36, '-') : null, options.profile ? hash('actor') : null)

  await db.batch([guest, 'legacy-expired-owner', 'short-expired-owner', 'short-grace-owner'].map(owner =>
    db.prepare('INSERT INTO guests(id, created_at) VALUES (?, ?)').bind(owner, now - 100 * day)))
  await db.batch([
    session('actor', now + 120), session('idle-boundary', cutoff), session('absolute', cutoff, cutoff),
    session('revoked-old', now + 120, now + day, cutoff), session('idle-grace', cutoff + 120),
    session('revoked-grace', now + 120, now + day, cutoff + 120),
    credential('legacy-old', cutoff - 90 * day, cutoff, { owner: 'legacy-expired-owner' }),
    credential('legacy-grace', cutoff - 90 * day, cutoff + 120, { revoked: cutoff + 120 }),
    credential('consumed-old', cutoff - 30, now + day, { consumed: cutoff, profile: 'connect' }),
    credential('revoked-old-token', cutoff - 30, now + day, { revoked: cutoff, reason: 'revoked', profile: 'connect' }),
    credential('replaced-old', cutoff - 30, now + day, { revoked: cutoff, reason: 'replaced', profile: 'connect' }),
    credential('consumed-grace', cutoff + 90, now + day, { consumed: cutoff + 120, profile: 'connect' }),
    credential('revoked-grace-token', cutoff + 90, now + day, { revoked: cutoff + 120, reason: 'revoked', profile: 'connect' }),
    credential('replaced-grace', cutoff + 90, now + day, { revoked: cutoff + 120, reason: 'replaced', profile: 'connect' }),
    // The effective sixty-second expiry wins over the legacy-looking stored expiry.
    credential('expired-short', cutoff - 60, now + day, { profile: 'connect', owner: 'short-expired-owner' }),
    credential('expired-short-grace', now - 90, now + day, { profile: 'connect', owner: 'short-grace-owner' }),
    credential('pending-connect', now, now + day, { profile: 'connect' }),
    credential('legacy-live', now - 89 * day, now + day),
  ])

  const actor = { hash: hash('actor'), guestId: guest }
  const status = async (label: string) => (await accessStatus(db, actor, label.padEnd(36, '-')))?.state
  check(await status('pending-connect') === 'pending', 'Expected a usable connect token before cleanup')
  const has = async (table: 'guest_sessions' | 'recovery_tokens', label: string) => Boolean(await db.prepare(
    `SELECT 1 FROM ${table} WHERE token_hash = ?`).bind(hash(label)).first())
  const scheduled = () => worker.scheduled({ scheduledTime: Date.now(), cron: '*/5 * * * *', noRetry() {} }, env)
  const expireRoom = () => db.prepare('UPDATE rooms SET created_at=unixepoch()-86400 WHERE id=?').bind(room).run()

  // A credential batch failure must leave both progress and deletes intact,
  // while the very same scheduled invocation physically removes the due room.
  await expireRoom()
  await db.prepare(`CREATE TRIGGER fixture_fail_retention BEFORE DELETE ON recovery_tokens
    BEGIN SELECT RAISE(ABORT, 'fixture retention failure'); END`).run()
  try {
    await scheduled()
    check(!await db.prepare('SELECT 1 FROM rooms WHERE id=?').bind(room).first(), 'Room cleanup did not run')
    check(await has('guest_sessions', 'idle-boundary'), 'Failed D1 batch did not roll back session deletion')
    check(!await db.prepare('SELECT 1 FROM credential_cleanup_cursor').first(), 'Failed batch advanced the cursor')
  } finally {
    await db.prepare('DROP TRIGGER fixture_fail_retention').run()
  }

  // Scoped guests keep the unique active-profile indexes in play at scale.
  await db.batch([
    db.prepare(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<250)
      INSERT INTO guests(id, created_at) SELECT 'retention-load-' || n, unixepoch()-200000 FROM seq`),
    db.prepare(`INSERT INTO guest_sessions (token_hash,guest_id,created_at,idle_expires_at,absolute_expires_at)
      SELECT printf('%064d', rowid),id,created_at,created_at+1,created_at+2 FROM guests WHERE id GLOB 'retention-load-*'`),
    db.prepare(`INSERT INTO recovery_tokens (token_hash,guest_id,created_at,expires_at)
      SELECT printf('%064d', rowid),id,created_at,created_at+1 FROM guests WHERE id GLOB 'retention-load-*'`),
  ])

  const metrics: Array<{ reads: number; writes: number }> = []
  const plans: string[][] = []
  const statements: string[] = []
  const observed = new Proxy(db, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => { statements.push(sql); return target.prepare(sql) }
      if (key === 'batch') return async (batch: D1PreparedStatement[]) => {
        const results = await target.batch(batch)
        metrics.push({ reads: results.reduce((n, r) => n + r.meta.rows_read, 0),
          writes: results.reduce((n, r) => n + r.meta.rows_written, 0) })
        return results
      }
      return Reflect.get(target, key)
    },
  })

  const valid = { transfer: hash('legacy-live'), connect: null }
  const expired = { transfer: hash('expired-short'), connect: hash('expired-short') }
  const policy = { idle: day, absolute: day * 2, recovery: day * 90 }
  const receiver = { hash: null, kind: 'anonymous' } as const
  const [first, redeemed, rejected] = await Promise.all([
    cleanupExpiredCredentials(observed),
    redeemRecovery(db, { hashes: valid, sessionHash: hash('new-session'), policy, receiver }),
    redeemRecovery(db, { hashes: expired, sessionHash: hash('invalid-session'), policy, receiver }),
  ])
  check('guest_id' in redeemed && redeemed.guest_id === guest, 'Usable recovery failed during cleanup')
  check('code' in rejected && rejected.code === 'invalid_recovery', 'Expired recovery redeemed during cleanup')
  check(first.sessions > 0 && first.sessions <= 32 && first.recovery > 0 && first.recovery <= 32, 'Invalid batch size')
  check(await has('guest_sessions', 'idle-grace') && await has('guest_sessions', 'revoked-grace'), 'Session grace not preserved')
  check(!await has('guest_sessions', 'idle-boundary') && !await has('guest_sessions', 'absolute')
    && !await has('guest_sessions', 'revoked-old'), 'Old terminal sessions survived')
  check(!await has('recovery_tokens', 'legacy-old') && !await has('recovery_tokens', 'revoked-old-token')
    && !await has('recovery_tokens', 'consumed-old') && !await has('recovery_tokens', 'replaced-old')
    && !await has('recovery_tokens', 'expired-short'), 'Old terminal credentials survived')
  check(await has('recovery_tokens', 'legacy-grace') && await has('recovery_tokens', 'expired-short-grace'), 'Recovery grace not preserved')

  for (const [index, statement] of statements.entries()) {
    const table = index < 2 ? 'guest_sessions' : 'recovery_tokens'
    const result = await db.prepare('EXPLAIN QUERY PLAN ' + statement).bind(table, index % 2 ? day : 32).all<{ detail: string }>()
    plans.push(result.results.map(row => row.detail))
    check(result.results.some(row => row.detail.includes('USING INTEGER PRIMARY KEY')), 'Credential cleanup failed to seek by rowid')
  }

  // Transfer revokes the first actor and pending connect token, but keeps status
  // records and their cooldown. A consumed source token has no FK from the session.
  const newActor = { hash: hash('new-session'), guestId: guest }
  check(!await identifyGuest(db, actor.hash, now), 'Transfer did not revoke the old device')
  check(await identifyGuest(db, newActor.hash, now), 'Transfer session is missing')
  check((await accessOptions(db, newActor.hash))?.connect_retry_after, 'Transfer lost the profile-access cooldown')
  check(await status('pending-connect') === undefined, 'Revoked session retained access to statuses')
  check(!await previewAccess(db, { transfer: hash('unused'), connect: hash('pending-connect') }, null), 'Revoked connect token remained usable')
  await credential('status-expired', now - 90, now + day, { profile: 'connect' }).run()
  // Point the fixture's historical statuses at the new session for direct state checks.
  await db.prepare('UPDATE recovery_tokens SET issuer_hash = ? WHERE issuer_hash = ?').bind(newActor.hash, actor.hash).run()
  for (const [label, expected] of [['consumed-grace', 'consumed'], ['replaced-grace', 'replaced'],
    ['revoked-grace-token', 'revoked'], ['pending-connect', 'revoked'], ['status-expired', 'expired']]) {
    check((await accessStatus(db, newActor, label.padEnd(36, '-')))?.state === expected, 'Historical access status changed')
  }
  await db.prepare('UPDATE recovery_tokens SET consumed_at=unixepoch()-86400 WHERE token_hash=?').bind(valid.transfer).run()
  for (let i = 0; i < 12; i++) {
    const next = await cleanupExpiredCredentials(observed)
    check(next.sessions <= 32 && next.recovery <= 32, 'Backlog exceeded a tick’s delete budget')
  }
  check(!await has('recovery_tokens', 'legacy-live') && await identifyGuest(db, newActor.hash, now), 'Purging used recovery invalidated its session')
  const load = await db.prepare(`SELECT
    (SELECT count(*) FROM guest_sessions WHERE guest_id GLOB 'retention-load-*') +
    (SELECT count(*) FROM recovery_tokens WHERE guest_id GLOB 'retention-load-*') AS n`).first<number>('n')
  check(load === 0, 'Backlog did not drain across ticks')
  check((await db.prepare('SELECT count(*) AS n FROM guests WHERE id GLOB ?').bind('retention-load-*').first<number>('n')) === 250,
    'Credential cleanup removed guests')
  check((await db.prepare('PRAGMA foreign_key_check').all()).results.length === 0, 'Credential cleanup broke foreign keys')
  const repeat = await cleanupExpiredCredentials(observed)
  check(repeat.sessions === 0 && repeat.recovery === 0, 'Repeated cleanup deleted extra credentials')
  await session('scheduled-retry', cutoff).run()
  for (let i = 0; i < 3; i++) await scheduled()
  check(!await has('guest_sessions', 'scheduled-retry'), 'Scheduled handler did not resume credential cleanup')
  return { metrics, plans }
}
