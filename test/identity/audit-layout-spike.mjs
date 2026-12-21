import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import process from 'node:process'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'
import { build } from 'esbuild'
import { cleanupExpiredRooms as cleanupCurrent } from '../../worker/cleanup/room-cleanup.ts'

const baseline = process.argv[3]
assert.ok(baseline, 'Supply the pass-four baseline checkout')
const { cleanupExpiredRooms: cleanupBaseline } = await import(pathToFileURL(resolve(baseline, 'worker/room-cleanup.ts')))
const upgrade = '0028_room_first_settlement_audit.sql'

async function detailStore(root) {
  const { outputFiles: [code] } = await build({
    entryPoints: [resolve(root, root === baseline ? 'worker/settlement-store.ts' : 'worker/settlements/settlement-store.ts')], bundle: true, write: false, format: 'esm',
  })
  return (await import('data:text/javascript;base64,' + Buffer.from(code.contents).toString('base64'))).roundDetail
}
const [oldDetail, newDetail] = await Promise.all([detailStore(baseline), detailStore('.')])

const evidence=[]
for (const roomFirst of [false,true]) {
  const mf=new Miniflare(convertV4MiniflareOptions({workers:[{name:'audit',modules:true,
    script:'export default {fetch(){return new Response()}}',compatibilityDate:'2026-11-23',d1Databases:{DB:'audit'}}]}))
  try {
    const db=await mf.getD1Database('DB','audit')
    const q=(sql,...args)=>db.prepare(sql).bind(...args)
    const batch=sql=>db.batch(sql.map(s=>db.prepare(s)))
    for(const file of readdirSync('migrations').filter(f=>f.endsWith('.sql')&&f<upgrade).sort())
      await batch(unstable_splitSqlQuery(readFileSync('migrations/'+file,'utf8')))
    const metrics={}
    function count(label,result) {
      const entry=metrics[label]??={reads:0,writes:0,sql:0}
      entry.sql++;entry.reads+=result.meta.rows_read;entry.writes+=result.meta.rows_written
    }
    async function seed(id,rounds,label) {
      const person=id+'p'
      await db.batch([q('INSERT INTO guests VALUES (?,unixepoch())',id),
        q('INSERT INTO rooms(id,organizer_guest_id,name,created_at) VALUES (?,?,?,unixepoch())',id,id,id),
        q('INSERT INTO participants(id,room_id,guest_id,display_name,normalized_name,created_at,claimed_at) VALUES (?,?,?,?,?,unixepoch(),unixepoch())',
          person,id,id,id,id)])
      const statements=[]
      for (let i=1;i<=rounds;i++) {
        const eid=id+'e'+i
        statements.push(q(`INSERT INTO expenses(id,room_id,description,amount,payer_id,consumer_ids,creator_id,last_actor_id,created_at,updated_at,revision,allocation_policy)
          VALUES (?,?,'test',100,?,?,?,?,unixepoch(),unixepoch(),1,'payer_remainder_v1')`,
        eid,id,person,JSON.stringify([person]),person,person),
        q(`INSERT INTO settlement_rounds(id,room_id,sequence,finalizer_participant_id,finalizer_guest_id,finalized_at,selection,balances)
            VALUES (?,?,?,?,?,unixepoch(),?,?)`,id+'r'+i,id,i,person,id,
        JSON.stringify([{expenseId:eid,expectedRevision:1}]),JSON.stringify([{participantId:person,balance:0}])))
      }
      for(let i=0;i<statements.length;i+=40) {
        const res=await db.batch(statements.slice(i,i+40))
        if(label) res.forEach((r,k)=>count(k%2?label:'expenses',r))
      }
    }
    await seed('old',100)
    const snapshot=async id=>(await q('SELECT * FROM settlement_audit WHERE room_id=? ORDER BY round_id',id).all()).results
    const old=await snapshot('old')
    assert.equal(old.length,100)
    if (roomFirst) {
      const migration = await batch(unstable_splitSqlQuery(readFileSync('migrations/'+upgrade,'utf8')))
      migration.forEach(r=>count('conversion',r))
      assert.deepEqual(await snapshot('old'),old)
    }
    await seed('new',100,'rounds')
    const audits=await snapshot('new')
    assert.equal(audits.length,100)
    const mixedWorker = []
    const actor = { guestId:'old', hash:'a'.repeat(64) }
    await q(`INSERT INTO guest_sessions(token_hash,guest_id,created_at,idle_expires_at,absolute_expires_at)
      VALUES (?, ?, unixepoch(), unixepoch()+600, unixepoch()+1200)`, actor.hash, actor.guestId).run()
    async function observeDetail(store, round, session) {
      let measured
      const metered = {
        prepare: sql => ({ bind: (...args) => ({
          query: q(sql,...args),
          plan: () => q('EXPLAIN QUERY PLAN ' + sql,...args).all(),
        }) }),
        async batch(statements) {
          const result = await db.batch(statements.map(statement => statement.query))
          const { results: plan } = await statements[0].plan()
          measured = {
            reads: result.reduce((total, row) => total + row.meta.rows_read, 0),
            writes: result.reduce((total, row) => total + row.meta.rows_written, 0),
            auditPlan: plan.filter(row => row.detail.includes('settlement_audit')).map(row => row.detail),
          }
          return result
        },
      }
      return { body:await store(metered,'old',round,session), ...measured }
    }
    for (const [label, round, session] of [
      ['first in room', 'oldr1', actor], ['last in room', 'oldr99', actor],
      ['missing', 'no-round', actor], ['unknown session', 'oldr99', {...actor, hash:'b'.repeat(64)}],
    ]) {
      const {body: before, ...oldWorker} = await observeDetail(oldDetail,round,session)
      const {body: after, ...newWorker} = await observeDetail(newDetail,round,session)
      assert.deepEqual(before,after)
      assert.equal(before?.row.action,label.endsWith('in room')?'round_finalized':undefined)
      mixedWorker.push({label,oldWorker,newWorker})
    }
    for (const audit of audits) {
      const lookup=await q(roomFirst?'SELECT action FROM settlement_audit WHERE room_id=? AND round_id=?':
        'SELECT action FROM settlement_audit WHERE round_id=?',...(roomFirst?['new',audit.round_id]:[audit.round_id])).all()
      assert.equal(lookup.results[0].action,'round_finalized')
      count('details',lookup)
    }
    // The FK to the globally unique parent round and the exact audit guard still disallow cross-room records.
    for (const statement of [
      q("INSERT OR REPLACE INTO settlement_audit SELECT * FROM settlement_audit WHERE room_id='new' AND round_id='newr1'"),
      q("INSERT INTO settlement_audit SELECT round_id,'old',action,'oldp','old',occurred_at FROM settlement_audit WHERE room_id='new' AND round_id='newr1'"),
      q("UPDATE settlement_audit SET occurred_at=occurred_at+1 WHERE room_id='new'"),
      q("DELETE FROM settlement_audit WHERE room_id='new'")]) await assert.rejects(statement.run(),/immutable|invalid_settlement_audit/)
    assert.deepEqual(await snapshot('new'),audits)
    await q("UPDATE rooms SET deleted_at=unixepoch() WHERE id='new'").run()
    await q("INSERT INTO room_cleanup(room_id,owner,lease_until) VALUES ('new','audit',unixepoch()+60)").run()
    const key=roomFirst?'(room_id,round_id)':'round_id'
    const fields=roomFirst?'room_id,round_id':'round_id'
    const eligible="SELECT 1 FROM room_cleanup WHERE room_id=?1 AND owner=?2 AND lease_until>unixepoch()"
    const deletion=await q(`DELETE FROM settlement_audit WHERE EXISTS (${eligible}) AND ${key} IN
      (SELECT ${fields} FROM settlement_audit WHERE room_id=?1 ORDER BY ${fields} LIMIT 100) RETURNING 1`,'new','audit').all()
    assert.equal(deletion.results.length,100)
    count('auditPurge',deletion)
    await q("UPDATE room_cleanup SET lease_until=unixepoch()-1 WHERE room_id='new'").run()
    const cleanup = roomFirst ? cleanupCurrent : cleanupBaseline
    for(let i=0;i<4;i++) if ((await cleanup(db,'new')).rooms) break
    assert.equal(await q("SELECT count(*) AS n FROM rooms WHERE id='new'").first('n'),0)
    assert.deepEqual(await snapshot('old'),old)
    assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results,[])
    evidence.push({roomFirst, preserved:old.length, auditRowsAtDetailProbe:old.length+audits.length, mixedWorker, metrics})
  } finally {await mf.dispose()}
}
if(process.argv[2]) writeFileSync(process.argv[2],JSON.stringify(evidence,null,2))
process.stdout.write('PASS populated settlement audit copy, direct integrity, 100 rounds, details and room purge\n')
