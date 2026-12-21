import { cleanupOrphanGuests } from '../../worker/cleanup/guest-cleanup'
import type { WorkerEnv } from '../../worker/environment'
import worker from '../../worker/index'

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

export async function testGuestCleanup(env: WorkerEnv, room: string) {
  const db = env.DB
  const foreignKeys = (await db.prepare(`
    SELECT name FROM sqlite_schema, pragma_foreign_key_list(name) AS fk
    WHERE type='table' AND fk."table"='guests' ORDER BY name`).all<{ name: string }>()).results.map(row => row.name)
  check(foreignKeys.join(',') === ['foreign_room_holds', 'guest_sessions', 'orphan_guest_candidates',
    'participants', 'recovery_tokens', 'room_creator_cooldowns', 'rooms', 'settlement_audit', 'settlement_rounds'].join(','),
  'Review orphan cleanup against the actual incoming guest foreign keys')
  const owner = await db.prepare('SELECT organizer_guest_id FROM rooms WHERE id=?').bind(room).first<string>('organizer_guest_id')
  check(owner, 'Missing active room')
  await db.batch([
    db.prepare(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<257)
      INSERT INTO guests(id,created_at) SELECT 'orphan-fixture-'||n,unixepoch()-200000 FROM seq`),
    db.prepare(`INSERT INTO orphan_guest_candidates(guest_id,observed_at)
      VALUES (?,unixepoch()-90000)`).bind(owner),
  ])
  const metrics: { reads: number; writes: number; deleted: number }[] = []
  const statements: string[] = []
  const observed = new Proxy(db, {
    get(target, key) {
      if (key === 'prepare') return (sql: string) => {
        if (statements.length < 4) statements.push(sql)
        return target.prepare(sql)
      }
      if (key === 'batch') return async (batch: D1PreparedStatement[]) => {
        const results = await target.batch(batch)
        metrics.push({ reads: results.reduce((n, r) => n + r.meta.rows_read, 0),
          writes: results.reduce((n, r) => n + r.meta.rows_written, 0), deleted: results.at(-1)!.results.length })
        return results
      }
      return Reflect.get(target, key)
    },
  })
  const count = () => db.prepare("SELECT count(*) AS n FROM guests WHERE id GLOB 'orphan-fixture-*'").first<number>('n')
  const candidate = (id: string) => db.prepare('SELECT observed_at FROM orphan_guest_candidates WHERE guest_id=?').bind(id).first()
  const cursor = () => db.prepare('SELECT * FROM guest_cleanup_cursor').first()
  const scheduled = () => worker.scheduled({ scheduledTime: Date.now(), cron: '*/5 * * * *', noRetry() {} }, env)
  for (let i = 0; i < 18; i++) check((await cleanupOrphanGuests(observed)).guests === 0, 'Deleted before grace')
  check(await count() === 257 && !await candidate(owner), 'Orphan grace or active references were ignored')
  check(await candidate('orphan-fixture-257'), 'Cursor missed the end of the backlog')
  await db.prepare("UPDATE orphan_guest_candidates SET observed_at=unixepoch()-86400 WHERE guest_id GLOB 'orphan-fixture-*'").run()

  // A new reference discovered after the grace marker prevents deletion.
  await db.prepare(`INSERT INTO recovery_tokens (token_hash,guest_id,created_at,expires_at)
    VALUES (?,'orphan-fixture-1',unixepoch(),unixepoch()+300)`).bind('a'.repeat(64)).run()
  const before = await cursor()
  await db.batch([
    db.prepare('UPDATE rooms SET created_at=unixepoch()-86400 WHERE id=?').bind(room),
    db.prepare(`CREATE TRIGGER fixture_fail_guest_gc BEFORE DELETE ON guests
      BEGIN SELECT RAISE(ABORT, 'fixture orphan cleanup failure'); END`),
  ])
  try {
    await scheduled()
    check(!await db.prepare('SELECT 1 FROM rooms WHERE id=?').bind(room).first(), 'Room cleanup failed independently of orphan GC')
    check(JSON.stringify(await cursor()) === JSON.stringify(before), 'Failed orphan batch advanced its cursor')
    check(await count() === 257 && await candidate('orphan-fixture-1'), 'Failed batch did not roll back')
  } finally {
    await db.prepare('DROP TRIGGER fixture_fail_guest_gc').run()
  }

  for (let i = 0; i < 36; i++) check((await cleanupOrphanGuests(observed)).guests <= 16, 'Exceeded per-tick guest slice')
  check(await count() === 1 && !await candidate('orphan-fixture-1'), 'Backlog or re-referenced marker was not drained')
  check(await db.prepare('SELECT 1 FROM guests WHERE id=?').bind(owner).first(), 'Deleted a guest with a live session')
  check((await db.prepare('PRAGMA foreign_key_check').all()).results.length === 0, 'Orphan cleanup broke a foreign key')
  const plans = await Promise.all(statements.map(async (sql, i) => {
    const stmt = db.prepare('EXPLAIN QUERY PLAN ' + sql)
    const bound = i === 0 ? stmt.bind('guests', 16) : i === 3 ? stmt.bind('guests', 86400) : stmt.bind('guests')
    return (await bound.all<{ detail: string }>()).results.map(row => row.detail)
  }))
  for (const plan of plans) check(plan.some(line => line.includes('USING INTEGER PRIMARY KEY')), 'Orphan cleanup did not seek by rowid')
  return { testedOrphans: 257, foreignKeys, metrics, plans }
}
