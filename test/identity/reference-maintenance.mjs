import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'

// Point the optional second argument at a checkout of d103f7a for a matched baseline.
const root = resolve(process.argv[3] ?? '.')
const { cleanupExpiredRooms } = await import(pathToFileURL(join(root, process.argv[3] ? 'worker/room-cleanup.ts' : 'worker/cleanup/room-cleanup.ts')))
const migrations = readdirSync(join(root, 'migrations')).filter(f => f.endsWith('.sql')).sort()
const maintenance = '0026_reference_maintenance.sql'
const evidence = { migration: [], rooms: {}, plans: {} }
// EXPLAIN compiles all trigger subprograms without executing the synthetic writes.
// Check every table and every UPDATE OF column for reads of the retired B-tree.
const planner = new DatabaseSync(':memory:')
try {
  for (const file of migrations.filter(f => f < maintenance)) planner.exec(readFileSync(join(root, 'migrations', file), 'utf8'))
  const { rootpage } = planner.prepare("SELECT rootpage FROM sqlite_schema WHERE name='rooms_by_expiry'").get()
  const tables = planner.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()
  const matched = []
  for (const { name } of tables) {
    const columns = planner.prepare('SELECT name FROM pragma_table_xinfo(?) WHERE hidden=0').all(name).map(c => c.name)
    for (const write of ['INSERT INTO ' + name + ' DEFAULT VALUES', 'DELETE FROM ' + name,
      'UPDATE ' + name + ' SET ' + columns.map(c => c + '=' + c).join(',')]) {
      const ops = planner.prepare('EXPLAIN ' + write).all()
      if (ops.some(op => (op.opcode === 'OpenRead' || op.opcode === 'ReopenIdx') && op.p2 === rootpage)) matched.push(write)
    }
  }
  evidence.triggerPlanAudit = { tables: tables.length, compiledWrites: tables.length * 3, readers: matched }
  assert.deepEqual(matched, [])
} finally {
  planner.close()
}
const mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: 'storage', modules: true,
  script: 'export default {fetch(){return new Response()}}', compatibilityDate: '2026-11-23',
  d1Databases: { DB: 'storage' } }] }))
try {
  const db = await mf.getD1Database('DB', 'storage')
  const q = (sql, ...values) => db.prepare(sql).bind(...values)
  async function apply(file) {
    const sql = unstable_splitSqlQuery(readFileSync(join(root, 'migrations', file), 'utf8'))
    return await db.batch(sql.map(statement => db.prepare(statement)))
  }
  const meta = ({ meta: { rows_read, rows_written, changes } }) => ({ rows_read, rows_written, changes })
  const columns = async (sql, ...args) => (await q(sql, ...args).raw()).map(row => row[0])
  for (const file of migrations.filter(f => f < maintenance)) await apply(file)

  async function room(id, profiles = 3) {
    const roster = Array.from({ length: profiles }, (_, i) => id + String(i).padStart(2, '0'))
    await q('INSERT INTO guests VALUES (?,unixepoch())', id).run()
    const inserted = await q('INSERT INTO rooms(id,organizer_guest_id,name,created_at) VALUES (?,?,?,unixepoch())',
      id, id, id).run()
    const participant = `INSERT INTO participants(id,room_id,guest_id,display_name,normalized_name,created_at,claimed_at)
      VALUES (?,?,?,?,?,unixepoch(),CASE WHEN ? IS NOT NULL THEN unixepoch() END)`
    await db.batch(roster.map((person, i) => q(participant, person, id, i ? null : id, person, person, i ? null : id)))
    evidence.rooms[id] = { insert: meta(inserted) }
    return roster
  }
  function expense(roomId, id, roster, consumers, payer = roster[0]) {
    return q(`INSERT INTO expenses(id,room_id,description,amount,payer_id,consumer_ids,creator_id,last_actor_id,
      created_at,updated_at,revision,allocation_policy) VALUES (?,?,'Test',1500,?,?,?,?,unixepoch(),unixepoch(),1,'payer_remainder_v1')`,
    id, roomId, payer, JSON.stringify(consumers), roster[0], roster[0])
  }
  const refs = id => columns('SELECT participant_id FROM expense_participant_refs WHERE expense_id=? ORDER BY participant_id', id)
  const legacy = await room('legacy')
  const peer = await room('neighbour', 1)
  await db.batch([expense('legacy','legacy-live', legacy, legacy), expense('legacy','legacy-deleted', legacy, legacy),
    expense('neighbour','unrelated', peer, peer), q("UPDATE expenses SET deleted_at=updated_at,revision=revision+1 WHERE id='legacy-deleted'")])
  const oldRefs = (await db.prepare('SELECT * FROM expense_participant_refs ORDER BY 1,2,3').all()).results
  const oldExpenses = (await db.prepare('SELECT * FROM expenses ORDER BY id').all()).results
  if (migrations.includes(maintenance)) evidence.migration = (await apply(maintenance)).map(meta)
  assert.deepEqual((await db.prepare('SELECT * FROM expense_participant_refs ORDER BY 1,2,3').all()).results, oldRefs)
  assert.deepEqual((await db.prepare('SELECT * FROM expenses ORDER BY id').all()).results, oldExpenses)
  assert.deepEqual(await refs('legacy-deleted'), [legacy[0]])
  const queryPlans = {
    globalCleanup: 'SELECT r.id FROM rooms r LEFT JOIN room_cleanup c ON c.room_id=r.id WHERE r.purge_at<=unixepoch() AND (c.room_id IS NULL OR c.lease_until<=unixepoch()) ORDER BY r.purge_at,r.id LIMIT 1',
    ownedRoom: "SELECT id FROM rooms WHERE organizer_guest_id='legacy' AND closed_at IS NULL AND deleted_at IS NULL AND expires_at>unixepoch()",
    roomById: "SELECT id FROM rooms WHERE id='legacy' AND deleted_at IS NULL AND expires_at>unixepoch()",
    memberships: "SELECT r.id FROM participants p JOIN rooms r ON r.id=p.room_id WHERE p.guest_id='legacy' AND r.expires_at>unixepoch()",
  }
  for (const [name, sql] of Object.entries(queryPlans)) {
    evidence.plans[name] = (await db.prepare('EXPLAIN QUERY PLAN ' + sql).all()).results.map(row => row.detail)
    assert.doesNotMatch(evidence.plans[name].join(' '), /rooms_by_expiry/)
  }
  assert.match(evidence.plans.globalCleanup.join(' '), /rooms_due_for_purge/)
  assert.match(evidence.plans.ownedRoom.join(' '), /owned_open_rooms/)

  const id = 'legacy-live'
  const update = (payer, consumers) => q(`UPDATE expenses SET payer_id=?,consumer_ids=?,amount=amount+1,
    revision=revision+1 WHERE id=?`, payer, JSON.stringify(consumers), id)
  await db.batch([q('INSERT INTO guests VALUES (?,unixepoch())', 'claimed'),
    q('UPDATE participants SET guest_id=?,claimed_at=unixepoch() WHERE id=?', 'claimed', legacy[1]),
    q("UPDATE participants SET membership_state='left',lifecycle_actor_id=id,membership_version=membership_version+1 WHERE id=?", legacy[1])])
  evidence.unchangedWithDeparture = meta(await update(legacy[0], legacy).run())
  await update(legacy[2], [legacy[0], legacy[2]]).run()
  assert.deepEqual(await refs(id), [legacy[0], legacy[2]])
  const currentRevision = () => q('SELECT revision FROM expenses WHERE id=?', id).first('revision')
  const revision = await currentRevision()
  for (const [payer, consumers] of [[legacy[1], [legacy[0]]], [legacy[0], legacy], [peer[0], [legacy[0]]],
    [legacy[0], [peer[0]]], [legacy[2], [legacy[0], legacy[0]]]]) {
    await assert.rejects(update(payer, consumers).run())
    assert.equal(await currentRevision(), revision)
    assert.deepEqual(await refs(id), [legacy[0], legacy[2]])
  }
  // An injected failure after removing a stale reference must restore the entire revision and projection.
  await update(legacy[0], [legacy[0]]).run()
  const beforeFault = await currentRevision()
  await q("CREATE TRIGGER injected BEFORE INSERT ON expense_participant_refs BEGIN SELECT RAISE(ABORT,'injected'); END").run()
  await assert.rejects(update(legacy[2], [legacy[2]]).run(), /injected/)
  await q('DROP TRIGGER injected').run()
  assert.equal(await currentRevision(), beforeFault)
  assert.deepEqual(await refs(id), [legacy[0]])
  await update(legacy[2], [legacy[2]]).run()
  assert.deepEqual(await refs(id), [legacy[2]])
  // Directly inserted extra pending refs disappear; a missing desired ref is repaired on the next reference change.
  await db.batch([q('DELETE FROM expense_participant_refs WHERE expense_id=? AND participant_id=?', id, legacy[2]),
    q('INSERT INTO expense_participant_refs VALUES (?,?,?)', 'legacy', id, legacy[1])])
  await update(legacy[0], [legacy[2]]).run()
  assert.deepEqual(await refs(id), [legacy[0], legacy[2]])

  const children = ['expense_participant_refs','settlement_audit','expenses','settlement_rounds',
    'calculation_versions','room_lifecycle_audit','room_invitations','participants']
  const childCount = async id => (await db.batch(children.map(table =>
    q('SELECT count(*) AS n FROM ' + table + ' WHERE room_id=?', id)))).reduce((n,r) => n+r.results[0].n,0)
  for (const count of [99,100,101,1500]) {
    const id = 'purge' + count
    const roster = await room(id, 15)
    const drafts = []
    for (let left = count; left > 0; left -= 15) {
      drafts.push(expense(id, id + '-' + drafts.length, roster, roster.slice(0, Math.min(left, 15))))
    }
    await db.batch(drafts)
    // Include a sealed reference and immutable audit in the populated cleanup graph.
    const selected = id + '-0'
    await q('INSERT INTO room_invitations(room_id,token) VALUES (?,?)', id, id.padEnd(43,'-')).run()
    const balances = roster.map((person, i) => ({ participantId: person, balance: i ? -100 : 1400 }))
    await q(`INSERT INTO settlement_rounds(id,room_id,sequence,finalizer_participant_id,finalizer_guest_id,
      finalized_at,selection,balances) VALUES (?,?,1,?,?,unixepoch(),?,?)`, id + '-round', id, roster[0], id,
    JSON.stringify([{ expenseId: selected, expectedRevision: 1 }]), JSON.stringify(balances)).run()
    await assert.rejects(q('DELETE FROM expense_participant_refs WHERE expense_id=?', selected).run(), /immutable/)
    const expiring = count === 100
    evidence.rooms[id].markDue = meta(await q(expiring ? 'UPDATE rooms SET created_at=unixepoch()-86400 WHERE id=?'
      : 'UPDATE rooms SET deleted_at=unixepoch() WHERE id=?', id).run())
    const expectedChildren = await childCount(id)
    await q("INSERT INTO room_cleanup(room_id,owner,lease_until) VALUES (?,'other',unixepoch()+120)", id).run()
    assert.equal((await cleanupExpiredRooms(db, id)).steps, 0)
    await q("UPDATE room_cleanup SET lease_until=unixepoch()-1 WHERE room_id=?", id).run()
    if (count === 101) {
      const rejected = []
      const loseLease = {
        prepare: sql => db.prepare(sql),
        batch: async statements => {
          if (!rejected.length) await q("UPDATE room_cleanup SET owner='replacement' WHERE room_id=?", id).run()
          const result = await db.batch(statements)
          rejected.push(result.map(meta))
          return result
        },
      }
      const interrupted = await cleanupExpiredRooms(loseLease, id)
      const expectedSteps = migrations.some(file => file.startsWith('0028')) ? 1 : 12
      assert.deepEqual(interrupted, { steps: expectedSteps, rooms: 0, children: 0, oldCounters: 0 })
      assert.equal(rejected.length, expectedSteps)
      assert.equal(await childCount(id), expectedChildren)
      assert.equal(await q('SELECT owner FROM room_cleanup WHERE room_id=? AND lease_until>unixepoch()', id).first('owner'), 'replacement')
      await q('UPDATE room_cleanup SET lease_until=unixepoch()-1 WHERE room_id=?', id).run()
      evidence.rooms[id].lostLease = rejected
    }
    if (count === 99) {
      await q("CREATE TRIGGER fail_stage BEFORE UPDATE OF stage ON room_cleanup WHEN NEW.stage=1 BEGIN SELECT RAISE(ABORT,'fault after delete'); END").run()
      await assert.rejects(cleanupExpiredRooms(db, id), /fault after delete/)
      assert.equal(await childCount(id), expectedChildren)
      assert.equal(await q('SELECT stage FROM room_cleanup WHERE room_id=?', id).first('stage'), 0)
      await q('DROP TRIGGER fail_stage').run()
    }
    let removedChildren = 0, removedRooms = 0
    const slices = []
    // Capture real D1 results on the product cleaner's batches. All other operations use the real binding directly.
    const tracedDb = { prepare(sql) {
      const statement = db.prepare(sql)
      if (!sql.startsWith('DELETE FROM rooms ')) return statement
      return { bind: (...values) => ({ all: async () => {
        const result = await statement.bind(...values).all()
        evidence.rooms[id].physicalDelete = meta(result)
        return result
      } }) }
    }, batch: async statements => {
      const results = await db.batch(statements)
      slices.push(results.map(r => ({ ...meta(r), returned: r.results.length, resultBytes: Buffer.byteLength(JSON.stringify(r.results)) })))
      return results
    } }
    const calls = []
    for (let call = 0; call < 6 && !removedRooms; call++) {
      const activity = await cleanupExpiredRooms(tracedDb, id)
      calls.push(activity)
      assert.ok(activity.steps > 0 && activity.steps <= 12)
      removedChildren += activity.children
      removedRooms += activity.rooms
    }
    assert.equal(removedRooms, 1)
    assert.equal(removedChildren, expectedChildren)
    assert.equal(await childCount(id), 0)
    assert.equal(await q('SELECT count(*) AS n FROM rooms WHERE id=?', id).first('n'), 0)
    assert.equal(await q('SELECT count(*) AS n FROM room_cleanup WHERE room_id=?', id).first('n'), 0)
    assert.deepEqual(await refs('unrelated'), peer)
    evidence.rooms[id].cleanup = { expectedChildren, calls, slices }
  }
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, [])
  evidence.status = 'PASS'
  if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(evidence, null, 2))
  process.stdout.write('PASS reference reconciliation, populated upgrade, lease fencing, bounded cleanup and direct child counts\n')
} finally {
  await mf.dispose()
}
