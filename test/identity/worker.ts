/// <reference types="node" />
import { AsyncLocalStorage } from 'node:async_hooks'
import worker from '../../worker/index'
export { RoomSync } from '../../worker/room-sync'
import { authenticatedSession } from '../../worker/session-auth'
import type { WorkerEnv } from '../../worker/environment'
import { isSessionLive, listRooms, membershipScope, roomDetailsQuery, type RoomDetailRow } from '../../worker/room-store'
import { roomAllowance } from '../../worker/rooms/create-room.store'
import { roomDetailsView } from '../../worker/rooms/room-views'
import { roomCodeRetryAfter } from '../../worker/room-code-rate-limit'
import { cleanupExpiredRooms } from '../../worker/room-cleanup'
import { createGuest, resolveGuest } from '../../worker/guest-store'
import { formerRooms } from '../../worker/calculation-store'
import { testCredentialCleanup } from './credential-cleanup'
import { testGuestCleanup } from './guest-retention'

// Only metered local fixtures install an application timestamp. Concurrent requests keep their own clock.
const benchmarkClock = new AsyncLocalStorage<number>()
const wallNow = Date.now.bind(Date)
Date.now = () => benchmarkClock.getStore() ?? wallNow()

const faults = {
  'session-insert': "BEFORE INSERT ON guest_sessions BEGIN SELECT RAISE(ABORT, 'fixture failure'); END",
  'recovery-insert': "BEFORE INSERT ON recovery_tokens BEGIN SELECT RAISE(ABORT, 'fixture failure'); END",
  'session-revoke': "BEFORE UPDATE OF revoked_at ON guest_sessions BEGIN SELECT RAISE(ABORT, 'fixture failure'); END",
  'expense-reference': "BEFORE INSERT ON expense_participant_refs BEGIN SELECT RAISE(ABORT, 'fixture reference failure'); END",
  'expense-reference-delete': "BEFORE DELETE ON expense_participant_refs BEGIN SELECT RAISE(ABORT, 'fixture reference deletion failure'); END",
  'settlement-assignment': 'BEFORE UPDATE OF settlement_round_id ON expenses BEGIN SELECT RAISE(IGNORE); END',
  'settlement-seal': "BEFORE UPDATE OF sealed ON settlement_rounds BEGIN SELECT RAISE(ABORT, 'fixture seal failure'); END",
  'settlement-audit': "BEFORE INSERT ON settlement_audit BEGIN SELECT RAISE(ABORT, 'fixture finalization audit failure'); END",
  'calculation-version': "BEFORE INSERT ON calculation_versions BEGIN SELECT RAISE(ABORT, 'fixture calculation version failure'); END",
}

const historyProbes = {
  'expense-assign-round': `UPDATE expenses SET settlement_round_id = ?, revision = revision WHERE id = ?`,
  'expense-replace': 'INSERT OR REPLACE INTO expenses SELECT * FROM expenses WHERE id = ?',
  'expense-policy-update': 'UPDATE expenses SET allocation_policy = ?, revision = revision + 1 WHERE id = ?',
  'expense-insert-old-writer': `INSERT INTO expenses (id, room_id, description, amount, payer_id, consumer_ids, creator_id, last_actor_id,
      created_at, updated_at, revision) SELECT ?, room_id, description, amount, payer_id, consumer_ids, creator_id, creator_id,
      unixepoch(), unixepoch(), 1 FROM expenses WHERE id = ?`,
  'expense-insert-policy': `INSERT INTO expenses (id, room_id, description, amount, payer_id, consumer_ids, creator_id, last_actor_id,
      created_at, updated_at, revision, allocation_policy) SELECT 'allocation-probe', room_id, description, amount, payer_id, consumer_ids, creator_id,
      creator_id, unixepoch(), unixepoch(), 1, ? FROM expenses WHERE id = ?`,
  'expense-hard-delete': 'DELETE FROM expenses WHERE id = ?',
  'expense-change-finalized': "UPDATE expenses SET amount = amount + 1, revision = revision + 1 WHERE id = ?",
  'expense-clear-round': 'UPDATE expenses SET settlement_round_id = NULL WHERE id = ?',
  'expense-insert-assigned': `INSERT INTO expenses (id,room_id,description,amount,payer_id,consumer_ids,creator_id,last_actor_id,
    created_at,updated_at,revision,deleted_at,settlement_round_id,allocation_policy) SELECT ?, room_id, description, amount, payer_id, consumer_ids,
    creator_id, creator_id, created_at, created_at, 1, NULL, ?1, allocation_policy FROM expenses WHERE id = ?2`,
  'expense-replace-ref': 'INSERT OR REPLACE INTO expense_participant_refs SELECT * FROM expense_participant_refs WHERE expense_id = ?',
  'expense-delete-ref': 'DELETE FROM expense_participant_refs WHERE expense_id = ?',
  'round-change-sequence': 'UPDATE settlement_rounds SET sequence = sequence + 1 WHERE id = ?',
  'round-change-balances': "UPDATE settlement_rounds SET balances = '[]' WHERE id = ?",
  'round-reopen': 'UPDATE settlement_rounds SET sealed = 0 WHERE id = ?',
  'round-delete': 'DELETE FROM settlement_rounds WHERE id = ?',
  'round-replace': 'INSERT OR REPLACE INTO settlement_rounds SELECT * FROM settlement_rounds WHERE id = ?',
  'round-replace-sequence': `INSERT OR REPLACE INTO settlement_rounds SELECT ?, room_id, sequence,
    finalizer_participant_id, finalizer_guest_id, finalized_at, selection, balances, 0 FROM settlement_rounds WHERE id = ?`,
  'round-insert-invalid-balances': `INSERT INTO settlement_rounds (id, room_id, sequence, finalizer_participant_id,
      finalizer_guest_id, finalized_at, selection, balances)
    SELECT ?, e.room_id, (SELECT coalesce(max(sequence), 0) + 1 FROM settlement_rounds WHERE room_id = e.room_id),
      p.id, p.guest_id, unixepoch(), json_array(json_object('expenseId', e.id, 'expectedRevision', e.revision)),
      json_array(json_object('participantId', p.id, 'balance', 1))
    FROM expenses AS e JOIN participants AS p ON p.id = e.creator_id WHERE e.id = ?`,
  'round-replace-audit': 'INSERT OR REPLACE INTO settlement_audit SELECT * FROM settlement_audit WHERE round_id = ?',
  'round-delete-audit': 'DELETE FROM settlement_audit WHERE round_id = ?',
}

async function fixture(request: Request, env: WorkerEnv) {
  const { DB: db } = env
  const input = await request.json<{ action: string; hash: string; fault: keyof typeof faults; room: string; id: string; value?: string; guests?: string[] }>()
  if (Object.hasOwn(historyProbes, input.action)) {
    const sql = historyProbes[input.action as keyof typeof historyProbes]
    const values = input.value === undefined ? [input.id] : [input.value, input.id]
    try {
      await db.prepare(sql).bind(...values).run()
      return Response.json({ error: null })
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : String(error) })
    }
  }
  switch (input.action) {
    case 'credential-cleanup':
      return Response.json(await testCredentialCleanup(env, input.room))
    case 'guest-cleanup':
      return Response.json(await testGuestCleanup(env, input.room))
    case 'retention-old-session':
      await db.prepare(`UPDATE guest_sessions SET created_at=unixepoch()-70*86400,
        idle_expires_at=unixepoch()+20*86400, absolute_expires_at=unixepoch()+20*86400 WHERE token_hash=?`).bind(input.hash).run()
      break
    case 'retention-old-recovery':
      await db.prepare(`UPDATE recovery_tokens SET created_at=unixepoch()-86400,
        expires_at=unixepoch()+89*86400 WHERE token_hash=?`).bind(input.hash).run()
      break
    case 'retention-window-ended':
      await db.prepare('UPDATE guest_retention_cutover SET started_at=unixepoch()-2*86400').run()
      break
    case 'calculator-cooldown-expire':
      await db.prepare('UPDATE room_creator_cooldowns SET expires_at=unixepoch() WHERE guest_id=?').bind(input.id).run()
      break
    case 'calculator-hold-expire':
      await db.prepare('UPDATE foreign_room_holds SET until_at=unixepoch() WHERE guest_id=?').bind(input.id).run()
      break
    case 'calculator-graph': {
      const tables=['rooms','participants','room_invitations','expenses','expense_participant_refs',
        'settlement_rounds','settlement_audit','calculation_versions','room_lifecycle_audit','room_cleanup']
      const values=await db.batch<{count:number}>(tables.map((table)=>db.prepare('SELECT count(*) AS count FROM '+table+
        ' WHERE '+(table==='rooms'?'id':'room_id')+'=?').bind(input.room)))
      return Response.json(Object.fromEntries(tables.map((table,index)=>[table,values[index].results[0].count])))
    }
    case 'capacity-budget-status':
      return Response.json((await db.prepare('SELECT family,spent,maximum FROM capacity_budget_probe WHERE room=? ORDER BY family')
        .bind(input.room).all()).results)
    case 'capacity-attempt-setup':
      await db.prepare(`CREATE TABLE attempt_budget_probe (
        room_id TEXT PRIMARY KEY, window INTEGER NOT NULL, attempts INTEGER NOT NULL
      ) STRICT, WITHOUT ROWID`).run()
      await db.prepare('CREATE INDEX attempt_budget_probe_expiry ON attempt_budget_probe(window,room_id)').run()
      break
    case 'capacity-without-reference-index':
      await db.prepare('DROP INDEX IF EXISTS expense_participant_refs_by_participant').run()
      break
    case 'capacity-retention-expire':
      await db.batch([
        db.prepare('UPDATE room_use_days SET utc_day=utc_day-1 WHERE guest_id=? AND utc_day=unixepoch()/86400').bind(input.id),
        ...(input.guests ?? []).map((id) => db.prepare('UPDATE foreign_room_holds SET until_at=unixepoch() WHERE guest_id=?').bind(id)),
      ])
      break
    case 'capacity-expire-room':
      await db.prepare('UPDATE rooms SET created_at=unixepoch()-86400 WHERE id=?').bind(input.room).run()
      break
    case 'capacity-cleanup':
      return Response.json(await cleanupExpiredRooms(db))
    case 'capacity-claim-interrupted': {
      await db.batch([
        db.prepare("INSERT INTO room_cleanup(room_id,owner,lease_until) VALUES (?,'interrupted',unixepoch()+120)").bind(input.room),
        db.prepare(`DELETE FROM expense_participant_refs WHERE (room_id,expense_id,participant_id) IN
          (SELECT room_id,expense_id,participant_id FROM expense_participant_refs WHERE room_id=?
            ORDER BY expense_id,participant_id LIMIT 100)`).bind(input.room),
      ])
      break
    }
    case 'capacity-reclaim':
      await db.prepare('UPDATE room_cleanup SET lease_until=unixepoch()-1 WHERE room_id=?').bind(input.room).run()
      break
    case 'capacity-admission':
      return Response.json((await db.prepare('SELECT utc_day, successful_creations FROM room_creation_days ORDER BY utc_day').all()).results)
    case 'capacity-previous-day':
      await db.prepare('UPDATE room_creation_days SET utc_day=utc_day-1').run()
      break
    case 'state': {
      const [guests, sessions, recovery] = await db.batch([
        db.prepare('SELECT * FROM guests ORDER BY id'),
        db.prepare('SELECT * FROM guest_sessions ORDER BY token_hash'),
        db.prepare('SELECT * FROM recovery_tokens ORDER BY token_hash'),
      ])
      return Response.json({ guests: guests.results, sessions: sessions.results, recovery: recovery.results })
    }
    case 'fault':
      await db.prepare(`CREATE TRIGGER identity_fixture_failure ${faults[input.fault]}`).run()
      break
    case 'clear':
      await db.prepare('DROP TRIGGER identity_fixture_failure').run()
      break
    case 'room-state': {
      const [rooms, roster, invites, lifecycle] = await db.batch([
        db.prepare('SELECT * FROM rooms ORDER BY id'),
        db.prepare('SELECT * FROM participants ORDER BY id'),
        db.prepare('SELECT room_id, join_code FROM room_invitations ORDER BY room_id'),
        db.prepare('SELECT * FROM room_lifecycle_audit ORDER BY id'),
      ])
      return Response.json({ rooms: rooms.results, roster: roster.results, invitations: invites.results, lifecycle: lifecycle.results })
    }
    case 'room-fail-invite':
      await db.prepare(`CREATE TRIGGER identity_fixture_failure BEFORE INSERT ON room_invitations
        BEGIN SELECT RAISE(ABORT, 'fixture invitation failure'); END`).run()
      break
    case 'room-code-clock': {
      const minute = 60
      try {
        const attempts = await Promise.all(Array.from({ length: 13 }, () => roomCodeRetryAfter(db, input.id, minute)))
        return Response.json({ accepted: attempts.filter((result) => result === null).length,
          throttled: attempts.filter((result) => result === 60).length,
          next: await roomCodeRetryAfter(db, input.id, minute + 60) })
      } finally {
        await db.prepare('DELETE FROM room_code_rate_limits').run()
      }
    }
    case 'room-code-global-deny':
      await db.prepare('INSERT OR REPLACE INTO room_code_rate_limits VALUES (-1, unixepoch() + 120, 240)').run()
      break
    case 'room-code-limit-clear':
      await db.prepare('DELETE FROM room_code_rate_limits').run()
      break
    case 'legacy-close-with-pending': {
      // Recreate the pre-0004 room shape for browser acceptance. Restore the live guard in the same transaction.
      const guard = await db.prepare("SELECT sql FROM sqlite_schema WHERE name='room_close_guard'").first<string>('sql')
      if (!guard || !input.room) return new Response(null, { status: 400 })
      await db.batch([
        db.prepare('DROP TRIGGER room_close_guard'),
        db.prepare('UPDATE rooms SET closed_at=max(created_at,unixepoch()) WHERE id=? AND closed_at IS NULL').bind(input.room),
        db.prepare(guard),
      ])
      break
    }
    case 'room-roster-grow': {
      const count = Number(input.value)
      if (!Number.isInteger(count) || count < 1 || count > 512) return new Response(null, { status: 400 })
      const trigger = await db.prepare("SELECT sql FROM sqlite_schema WHERE name='retained_profile_limit'").first<string>('sql')
      if (!trigger) throw new Error('Missing retained profile guard')
      const sequence = 'WITH RECURSIVE series(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM series WHERE n < ?)'
      const suffix = "substr(?, -4) || printf('%08d', n)"
      await db.batch([
        db.prepare('DROP TRIGGER retained_profile_limit'),
        db.prepare(`${sequence} INSERT INTO guests SELECT '00000000-0000-4000-8100-' || ${suffix}, 1 FROM series`)
          .bind(count, input.room),
        db.prepare(`${sequence} INSERT INTO participants (id, room_id, guest_id, display_name, normalized_name, created_at, claimed_at)
          SELECT '00000000-0000-4000-8200-' || ${suffix}, ?, '00000000-0000-4000-8100-' || ${suffix},
            printf('Claimed %03d', n), printf('claimed %03d', n), unixepoch() + n, unixepoch() + n FROM series`)
          .bind(count, input.room, input.room, input.room),
        db.prepare(`${sequence} INSERT INTO participants (id, room_id, guest_id, display_name, normalized_name, created_at, claimed_at)
          SELECT '00000000-0000-4000-8300-' || ${suffix}, ?, NULL,
            printf('Free %03d', n), printf('free %03d', n), unixepoch() + n, NULL FROM series`)
          .bind(count, input.room, input.room),
        db.prepare(trigger),
      ])
      break
    }
    case 'legacy-foreign-membership': {
      const trigger = await db.prepare("SELECT sql FROM sqlite_schema WHERE name='retained_foreign_room_join'")
        .first<string>('sql')
      const participantId = crypto.randomUUID()
      await db.batch([
        ...(trigger ? [db.prepare('DROP TRIGGER retained_foreign_room_join')] : []),
        db.prepare(`INSERT INTO participants(id,room_id,guest_id,display_name,normalized_name,created_at,claimed_at)
          VALUES (?,?,?,'Юлія','юлія',unixepoch(),unixepoch())`).bind(participantId,input.room,input.id),
        ...(trigger ? [db.prepare(trigger)] : []),
      ])
      return Response.json({participantId})
    }
    case 'expense-state': {
      const [expenses, refs] = await db.batch([
        db.prepare('SELECT * FROM expenses WHERE room_id = ? ORDER BY id').bind(input.room),
        db.prepare('SELECT * FROM expense_participant_refs WHERE room_id = ? ORDER BY expense_id, participant_id').bind(input.room),
      ])
      return Response.json({ expenses: expenses.results, refs: refs.results })
    }
    case 'settlement-state': {
      const room = await db.prepare('SELECT closed_at FROM rooms WHERE id = ?').bind(input.room).first<{ closed_at: number | null }>()
      const [expenses, rounds, roundAudit] = await db.batch([
        db.prepare('SELECT * FROM expenses WHERE room_id = ? ORDER BY id').bind(input.room),
        db.prepare('SELECT * FROM settlement_rounds WHERE room_id = ? ORDER BY sequence').bind(input.room),
        db.prepare('SELECT * FROM settlement_audit WHERE room_id = ? ORDER BY round_id').bind(input.room),
      ])
      return Response.json({
        closedAt: room?.closed_at, expenses: expenses.results,
        rounds: rounds.results, roundAudit: roundAudit.results,
      })
    }
    case 'expire-idle':
      await db.prepare(`UPDATE guest_sessions SET created_at = unixepoch() - 2, idle_expires_at = unixepoch()
        WHERE token_hash = ?`).bind(input.hash).run()
      break
    case 'short-idle':
      await db.prepare('UPDATE guest_sessions SET idle_expires_at = unixepoch() + 60 WHERE token_hash = ?').bind(input.hash).run()
      break
    case 'expire-absolute':
      await db.prepare(`UPDATE guest_sessions SET created_at = unixepoch() - 2,
        idle_expires_at = unixepoch(), absolute_expires_at = unixepoch() WHERE token_hash = ?`)
        .bind(input.hash).run()
      break
    case 'near-absolute':
      await db.prepare(`UPDATE guest_sessions SET created_at = unixepoch() - 7*86400 + 3600,
        idle_expires_at = unixepoch() + 3600, absolute_expires_at = unixepoch() + 3600
        WHERE token_hash = ?`).bind(input.hash).run()
      break
    case 'expire-recovery':
      await db.prepare(`UPDATE recovery_tokens SET created_at = unixepoch() - 2, expires_at = unixepoch()
        WHERE token_hash = ?`).bind(input.hash).run()
      break
    case 'another-active-session':
      await db.prepare(`INSERT INTO guest_sessions
        (token_hash, guest_id, created_at, idle_expires_at, absolute_expires_at)
        VALUES (?, ?, unixepoch(), unixepoch() + 300, unixepoch() + 600)`).bind(input.hash, input.id).run()
      break
    case 'end-profile-access-minute':
      await db.prepare(`UPDATE recovery_tokens SET created_at = MIN(created_at, unixepoch() - 60),
        expires_at = MIN(expires_at, unixepoch())
        WHERE guest_id = ? AND credential_id IS NOT NULL`).bind(input.id).run()
      break
    case 'overlong-profile-access':
      await db.prepare(`UPDATE recovery_tokens SET created_at = unixepoch() - 60, expires_at = unixepoch() + 600
        WHERE token_hash = ? AND credential_id IS NOT NULL`).bind(input.hash).run()
      break
    default:
      return new Response(null, { status: 400 })
  }
  return new Response(null, { status: 204 })
}

// Hold independent racing requests at the Worker boundary before either enters the app.
const waves = new Map<string, { arrived: number; left: number }>()
const holds = new Map<string, { arrived: boolean; released: boolean }>()

function withFixtureCode(db: D1Database, code: string, forcedWrites: number): D1Database {
  return new Proxy(db, {
    get(target, property) {
      if (property === 'prepare') return (sql: string) => {
        const statement = target.prepare(sql)
        if (!sql.startsWith('INSERT INTO room_invitations')) return statement
        return {
          bind(room: string, token: string, generated: string) {
            return statement.bind(room, token, forcedWrites-- > 0 ? code || null : generated)
          },
        }
      }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

async function holdWrite(request: Request, env: WorkerEnv, key: string, batchesBeforeWrite: number) {
  const hold = { arrived: false, released: false }
  holds.set(key, hold)
  const db = new Proxy(env.DB, {
    get(target, property) {
      if (property === 'batch') return async (statements: D1PreparedStatement[]) => {
        if (batchesBeforeWrite-- > 0) return target.batch(statements)
        hold.arrived = true
        const deadline = Date.now() + 5_000
        while (!hold.released && Date.now() < deadline) await scheduler.wait(5)
        if (!hold.released) throw new Error('Fixture timed out before releasing the write')
        return target.batch(statements)
      }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  try { return await worker.fetch(request, { ...env, DB: db }) } finally { holds.delete(key) }
}

async function probeInvitation(request: Request, env: WorkerEnv, operation: string) {
  const hold = { arrived: false, released: false }
  const matches: Record<string, string> = {
    preview: 'WITH snapshot AS',
    retrieve: 'SELECT token, join_code FROM room_invitations',
    provision: 'UPDATE room_invitations SET join_code',
    join: 'INSERT INTO participants',
    duplicate: 'SELECT p.display_name, CASE WHEN',
  }
  let metrics: D1Result['meta'] | undefined
  async function pause() {
    if (hold.arrived) return
    hold.arrived = true
    const deadline = Date.now() + 5_000
    while (!hold.released && Date.now() < deadline) await scheduler.wait(5)
    if (!hold.released) throw new Error('Fixture timed out before invitation operation')
  }
  if (operation !== 'measure') holds.set(operation, hold)
  const db = new Proxy(env.DB, {
    get(target, property) {
      if (property === 'batch' && operation === 'claim') return async (statements: D1PreparedStatement[]) => {
        await pause()
        return target.batch(statements)
      }
      if (property === 'prepare') return (sql: string) => {
        const statement = target.prepare(sql)
        const measuring = operation === 'measure' && sql.startsWith(matches.preview)
        if (!measuring && !(matches[operation] && sql.startsWith(matches[operation]))) return statement
        return { bind: (...values: unknown[]) => {
          const bound = statement.bind(...values)
          return {
            async first() { await pause(); return bound.first() },
            async all() {
              if (!measuring) await pause()
              const result = await bound.all()
              metrics = result.meta
              return result
            },
          }
        } }
      }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  try {
    const original = await worker.fetch(request, { ...env, DB: db })
    if (!metrics) return original
    const response = new Response(original.body, original)
    response.headers.set('X-Test-D1-Rows-Read', String(metrics.rows_read))
    response.headers.set('X-Test-D1-Duration', String(metrics.duration))
    return response
  } finally { holds.delete(operation) }
}

async function measureAccessRead(request: Request, env: WorkerEnv) {
  let reads = 0
  let writes = 0
  let statements = 0
  const db = new Proxy(env.DB, {
    get(target, property) {
      if (property === 'prepare') return (sql: string) => ({
        bind: (...values: unknown[]) => ({
          async first() {
            const result = await target.prepare(sql).bind(...values).all()
            reads += result.meta.rows_read ?? 0
            writes += result.meta.rows_written ?? 0
            statements++
            return result.results[0] ?? null
          },
        }),
      })
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  const result = await worker.fetch(request, { ...env, DB: db })
  const response = new Response(result.body, result)
  response.headers.set('X-Test-Access-Metrics', [statements, reads, writes].join(','))
  return response
}

async function measureCapacity(request: Request, env: WorkerEnv, path: string) {
  const meters = { calls: 0, attempts: 0, covered: 0, reads: 0, writes: 0, resultBytes: 0, dbBytes: null as number | null }
  const session = { reads: 0, writes: 0, changes: 0 }
  const authorization = { reads: 0, writes: 0, changes: 0 }
  const identityStatements = new WeakSet<D1PreparedStatement>()
  const diagnostics: {reads:number; returned:number}[] = []
  const profile = request.headers.has('X-Test-SQL-Profile') ? new Map<string, {reads:number; writes:number; calls:number}>() : undefined
  const labels = new WeakMap<D1PreparedStatement, string>()
  const diagnosticStatements = new WeakSet<D1PreparedStatement>()
  const bindings = new WeakMap<object,D1PreparedStatement>()
  function record(result: D1Result) {
    if (typeof result.meta.rows_read !== 'number' || typeof result.meta.rows_written !== 'number') return
    meters.covered++
    meters.resultBytes += new TextEncoder().encode(JSON.stringify(result.results ?? [])).length
    meters.reads += result.meta.rows_read
    meters.writes += result.meta.rows_written
    if (typeof result.meta.size_after === 'number') meters.dbBytes = result.meta.size_after
  }
  function recordIdentity(result: D1Result) {
    authorization.reads += result.meta.rows_read
    authorization.writes += result.meta.rows_written
    authorization.changes += result.meta.changes
  }
  function recordProfile(statement: D1PreparedStatement, result: D1Result) {
    if (!profile) return
    const key = labels.get(statement)!
    const row = profile.get(key) ?? { reads:0, writes:0, calls:0 }
    row.reads += result.meta.rows_read
    row.writes += result.meta.rows_written
    row.calls++
    profile.set(key, row)
  }
  function wrap(statement: D1PreparedStatement, renewal: boolean, diagnostic: boolean, identity: boolean, label: string) {
    async function execute(method: 'run' | 'all') {
      meters.calls++
      meters.attempts++
      const result = await statement[method]()
      record(result)
      recordProfile(statement, result)
      if (identity) recordIdentity(result)
      if (renewal) {
        session.reads += result.meta.rows_read
        session.writes += result.meta.rows_written
        session.changes += result.meta.changes
      }
      return result
    }
    const wrapper = {
      bind: (...values: unknown[]) => wrap(statement.bind(...values), renewal, diagnostic, identity, label),
      all: () => execute('all'),
      run: () => execute('run'),
      async first() { return (await execute('all')).results[0] ?? null },
    }
    bindings.set(wrapper,statement)
    if (profile) labels.set(statement, label)
    if (identity) identityStatements.add(statement)
    if (diagnostic) diagnosticStatements.add(statement)
    return wrapper
  }
  const db = {
    prepare: (sql: string) => {
      if (request.method !== 'GET' && request.headers.has('X-Test-Receipt-Read-Failure') &&
          sql.includes('INDEXED BY expenses_pending_by_room')) throw new Error('Injected failure after commit')
      const match = profile && sql.trim().match(/^(INSERT INTO|UPDATE|DELETE FROM)\s+(\w+)/i)
      return wrap(env.DB.prepare(sql), /^UPDATE guest_sessions\s+SET idle_expires_at/i.test(sql.trim()), sql.includes('SELECT e.*, r.closed_at'),
        /^(UPDATE guest_sessions|SELECT guest_id FROM guest_sessions|INSERT INTO (guests|guest_sessions) )/i.test(sql.trim()),
        match ? match[1] + ' ' + match[2] : 'read or DDL')
    },
    async batch(batch: object[]) {
      meters.calls++
      meters.attempts += batch.length
      const results = await env.DB.batch(batch.map((statement) => {
        const query = bindings.get(statement)
        if (!query) throw new Error('Missing metered D1 statement')
        return query
      }))
      results.forEach((result,i) => {
        record(result)
        recordProfile(bindings.get(batch[i])!, result)
        if (identityStatements.has(bindings.get(batch[i])!)) recordIdentity(result)
        if (diagnosticStatements.has(bindings.get(batch[i])!)) diagnostics.push({reads:result.meta.rows_read,returned:result.results.length})
      })
      return results
    },
  } as unknown as D1Database
  const started = performance.now()
  let original: Response
  if (path === '/__test-capacity-freshness') {
    // Experiment only. Every mutation advances a retained row revision or the sealed count.
    const url = new URL(request.url)
    const room = url.searchParams.get('room') ?? ''
    const actor = await authenticatedSession(request, url, {...env, DB:db})
    if (!actor) original = Response.json({}, {status:401})
    else {
      const scope = membershipScope(room,actor)
      const [roster, stamp] = await db.batch([
        roomDetailsQuery(db,room,actor),
        db.prepare(`SELECT coalesce(sum(revision),0) AS revisions, count(settlement_round_id) AS finalized
          FROM expenses WHERE room_id=? AND EXISTS (${scope.sql})`).bind(room,...scope.values),
      ])
      original = roster.results.length
        ? Response.json({details:roomDetailsView(roster.results as RoomDetailRow[]), ...stamp.results[0] as {revisions:number; finalized:number}})
        : Response.json({}, {status:404})
    }
  } else if (path === '/__test-capacity-landing') {
    const actor = await authenticatedSession(request, new URL(request.url), { ...env, DB: db })
    if (!actor) original = Response.json({error:{code:'session_required'}}, {status:401})
    else {
      const [memberships, allowance, former] = await Promise.all([
        listRooms(db, actor), roomAllowance(db, actor), formerRooms(db, actor, null),
      ])
      original = allowance && await isSessionLive(db, actor)
        ? Response.json({guestId:actor.guestId, roomIds:memberships.results.map(row=>row.id), allowance, former})
        : Response.json({error:{code:'session_required'}}, {status:401})
    }
  } else if (path === '/__test-capacity-cleanup') {
    original = Response.json(await cleanupExpiredRooms(db))
  } else if (path === '/__test-capacity-budget-init') {
    const { room, family } = await request.json<{room: string; family: string}>()
    const envelope = family === 'flex' ? [130,80,25] : [110,40,18]
    const rules = [
      ['create','INSERT','expenses',envelope[0],'1'],
      ['edit','UPDATE','expenses',envelope[1],'NEW.deleted_at IS NULL AND NEW.settlement_round_id IS NULL'],
      ['profile','INSERT','participants',envelope[2],'1'],
    ] as const
    await db.batch([
      db.prepare(`CREATE TABLE IF NOT EXISTS capacity_budget_probe (
        room TEXT NOT NULL,family TEXT NOT NULL,spent INTEGER NOT NULL,maximum INTEGER NOT NULL,
        PRIMARY KEY(room,family),CHECK(spent<=maximum)) WITHOUT ROWID`),
      ...rules.flatMap(([rule,event,table,max,when])=>[
        db.prepare('INSERT INTO capacity_budget_probe VALUES (?,?,0,?)').bind(room,rule,max),
        db.prepare(`CREATE TRIGGER IF NOT EXISTS budget_probe_${rule} AFTER ${event} ON ${table} WHEN ${when}
          BEGIN UPDATE capacity_budget_probe SET spent=spent+1 WHERE room=NEW.room_id AND family='${rule}'; END`),
      ]),
    ])
    original = Response.json({ready:true})
  } else if (path === '/__test-capacity-budget-remove') {
    const {room} = await request.json<{room:string}>()
    await db.prepare('DELETE FROM capacity_budget_probe WHERE room=?').bind(room).run()
    original = Response.json({removed:true})
  } else if (path === '/__test-capacity-attempt') {
    const { room, window } = await request.json<{room: string; window: number}>()
    const allowed = await db.prepare(`INSERT INTO attempt_budget_probe VALUES (?,?,1)
      ON CONFLICT(room_id) DO UPDATE SET window=excluded.window,
        attempts=CASE WHEN window<excluded.window THEN 1 ELSE attempts+1 END
      WHERE window<excluded.window OR (window=excluded.window AND attempts<2)
      RETURNING attempts`).bind(room,window).first<{attempts: number}>()
    original = Response.json({allowed: Boolean(allowed)}, {status: allowed ? 200 : 429})
  } else if (path === '/__test-capacity-attempt-expiry') {
    const { window } = await request.json<{window: number}>()
    const { results } = await db.prepare(`DELETE FROM attempt_budget_probe WHERE room_id IN (
      SELECT room_id FROM attempt_budget_probe WHERE window<? ORDER BY window,room_id LIMIT 100) RETURNING room_id`)
      .bind(window).all()
    original = Response.json({ removed: results.length })
  } else if (path === '/__test-capacity-session') {
    const { old, extend } = await request.json<{ old: boolean; extend: boolean }>()
    const now = Math.floor(wallNow() / 1000)
    const hash = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2,'0')).join('')
    await createGuest(env.DB, hash, now - 1, { idle: 100, absolute: 3600, recovery: 100 })
    const idle = extend ? 100 : 99
    const actor = old
      ? await db.prepare(`UPDATE guest_sessions SET idle_expires_at=MAX(idle_expires_at,MIN(absolute_expires_at,?))
          WHERE token_hash=? AND revoked_at IS NULL AND idle_expires_at>MAX(?,unixepoch())
          AND absolute_expires_at>MAX(?,unixepoch()) RETURNING guest_id`)
        .bind(now + idle, hash, now, now).first()
      : await resolveGuest(db, hash, now, idle)
    const updated = await env.DB.prepare('SELECT idle_expires_at FROM guest_sessions WHERE token_hash=?').bind(hash).first<number>('idle_expires_at')
    original = Response.json({ resolved: Boolean(actor), idleSeconds: (updated ?? 0) - now })
  } else {
    original = await worker.fetch(request, {...env,DB:db})
  }
  const response = new Response(original.body, original)
  response.headers.set('X-Test-Capacity', JSON.stringify({...meters, session, authorization, diagnostics,
    ...(profile && { sqlProfile: Object.fromEntries(profile) }), elapsed: performance.now()-started}))
  return response
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url)
    if (request.headers.has('X-Test-Capacity')) {
      const seconds = request.headers.get('X-Test-Session-Clock')
      return seconds === null ? measureCapacity(request,env,pathname)
        : benchmarkClock.run(Number(seconds) * 1000, () => measureCapacity(request,env,pathname))
    }
    if (request.method === 'GET' && request.headers.get('X-Test-Access-Metrics') &&
      ['/api/profile-access', '/api/profile-access/status', '/api/session/status'].includes(pathname)) {
      return measureAccessRead(request, env)
    }
    if (pathname === '/__ready') {
      const { results } = await env.DB.prepare('SELECT name FROM d1_migrations ORDER BY id').all()
      return Response.json(results)
    }
    if (pathname === '/__fixture' && request.method === 'POST') return fixture(request, env)
    const fixtureCode = request.headers.get('X-Test-Room-Code')
    if (pathname === '/api/rooms' && request.method === 'POST' && fixtureCode !== null) {
      const forcedWrites = Number(request.headers.get('X-Test-Room-Code-Collisions') ?? 1)
      return worker.fetch(request, { ...env, DB: withFixtureCode(env.DB, fixtureCode, forcedWrites) })
    }
    const holdKey = request.headers.get('X-Test-Write-Hold')
    if (holdKey && pathname === '/__write-hold') {
      const hold = holds.get(holdKey)
      if (request.method === 'POST' && hold) hold.released = true
      return Response.json({ arrived: hold?.arrived ?? false, released: hold?.released ?? false })
    }
    const inviteProbe = request.headers.get('X-Test-Invite-Probe')
    if (inviteProbe && (pathname.startsWith('/api/invitations/') || pathname.endsWith('/invitation'))) {
      return probeInvitation(request, env, inviteProbe)
    }
    if (holdKey && request.method === 'POST' && /^\/api\/rooms\/[^/]+\/settlements$/.test(pathname)) {
      return holdWrite(request, env, holdKey, 1)
    }
    if (holdKey && request.method === 'PATCH' && /^\/api\/rooms\/[^/]+\/expenses\/[^/]+$/.test(pathname)) {
      return holdWrite(request,env,holdKey,0)
    }
    const key = request.headers.get('X-Test-Wave')
    const racingRoomOrIdentity = (request.method === 'POST'
      && ['/api/recovery/redeem', '/api/profile-access', '/api/profile-access/redeem', '/api/rooms', '/api/invitations/join'].includes(pathname))
      || (request.method === 'DELETE' && pathname === '/api/profile-access')
    const racingExpense = ['POST', 'PATCH'].includes(request.method) && /^\/api\/rooms\/[^/]+\/expenses(?:\/[^/]+)?$/.test(pathname)
    const racingSettlement = request.method === 'POST' && /^\/api\/rooms\/[^/]+\/(settlements|close)$/.test(pathname)
    if (!key || (!racingRoomOrIdentity && !racingExpense && !racingSettlement)) return worker.fetch(request, env)
    const wave = waves.get(key) ?? { arrived: 0, left: 0 }
    waves.set(key, wave)
    wave.arrived++
    try {
      const deadline = Date.now() + 5_000
      while (wave.arrived < 2 && Date.now() < deadline) await scheduler.wait(2)
      if (wave.arrived !== 2) return new Response(null, { status: 500 })
      const original = await worker.fetch(request, env)
      const response = new Response(original.body, original)
      response.headers.set('X-Test-Arrivals', String(wave.arrived))
      return response
    } finally {
      if (++wave.left === 2 || wave.arrived !== 2) waves.delete(key)
    }
  },
} satisfies ExportedHandler<WorkerEnv>
