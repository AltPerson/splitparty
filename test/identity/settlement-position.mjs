import assert from 'node:assert/strict'
import console from 'node:console'
import { readFileSync, readdirSync } from 'node:fs'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'

// Start before the allocation change to exercise both policies in legacy rooms
// that exceed the current creation limit. All migrations and assertions use D1.
const mf = new Miniflare(convertV4MiniflareOptions({ workers:[{ name:'legacy', modules:true,
  script:'export default {fetch(){return new Response()}}', compatibilityDate:'2026-11-23', d1Databases:{DB:'positions'} }] }))
try {
  const db = await mf.getD1Database('DB','legacy')
  const files = readdirSync('migrations').filter(file=>file.endsWith('.sql')).sort()
  async function migrate(from,to) {
    for (const file of files.filter(file=>file>=from && file<to)) {
      await db.batch(unstable_splitSqlQuery(readFileSync('migrations/'+file,'utf8')).map(sql=>db.prepare(sql)))
    }
  }
  const rooms = [{id:'ascending',size:101},{id:'reverse',size:150},{id:'historic',size:2}]
  const expenseId = (room,i)=>room+'-'+String(i).padStart(3,'0')
  function expense(room,i) {
    return db.prepare(`INSERT INTO expenses(id,room_id,description,amount,payer_id,consumer_ids,creator_id,last_actor_id,
      created_at,updated_at,revision${i?',allocation_policy':''}) VALUES (?,?,'expense',3,?,?,?,?,unixepoch(),unixepoch(),1${i?",'payer_remainder_v1'":''})`)
      .bind(expenseId(room,i),room,room+'b',JSON.stringify([room+'a',room+'b']),room+'b',room+'b')
  }
  const selectionFor = (room,n)=>Array.from({length:n},(_,i)=>({expenseId:expenseId(room,i),expectedRevision:1}))
  function seal(room,selection,seq=1,delta=0) {
    const net = selection.length + Number(selection.some(e=>e.expenseId===expenseId(room,0)))
    return db.prepare(`INSERT INTO settlement_rounds(id,room_id,sequence,finalizer_participant_id,finalizer_guest_id,
      finalized_at,selection,balances) VALUES(?,?,?,?,?,unixepoch(),?,?)`).bind(room+'-'+seq,room,seq,room+'b',room,
      JSON.stringify(selection),JSON.stringify([{participantId:room+'a',balance:-net},{participantId:room+'b',balance:net+delta}])).run()
  }
  await migrate('0001','0008')
  for (const {id} of rooms) {
    await db.batch([
      db.prepare('INSERT INTO guests VALUES (?,unixepoch())').bind(id),
      db.prepare('INSERT INTO rooms(id,organizer_guest_id,name,created_at) VALUES(?,?,?,unixepoch())').bind(id,id,id),
      ...['a','b'].map(actor=>db.prepare(`INSERT INTO participants(id,room_id,guest_id,display_name,normalized_name,created_at,claimed_at)
        VALUES (?,?,?,?,?,unixepoch(),CASE WHEN ? IS NOT NULL THEN unixepoch() END)`).bind(id+actor,id,actor==='b'?id:null,actor,actor,actor==='b'?id:null)),
      expense(id,0),
    ])
  }
  await migrate('0008','0016')
  for (const {id,size} of rooms) await db.batch(Array.from({length:size-1},(_,i)=>expense(id,i+1)))
  await seal('historic',selectionFor('historic',1))
  await migrate('0016','9999')
  const sealed = await db.prepare('SELECT id,round_position FROM expenses WHERE settlement_round_id IS NOT NULL').all()
  assert.deepEqual(sealed.results,[{id:expenseId('historic',0), round_position:null}])
  await assert.rejects(db.prepare("UPDATE expenses SET round_position=0 WHERE id=?").bind(expenseId('historic',0)).run(),/history_immutable/)
  for (const {id,size} of rooms.slice(0,2)) {
    const selection=selectionFor(id,size)
    if(id==='reverse')selection.reverse()
    const wrong=[...selection]
    wrong[1]={...selection[1],expectedRevision:2}
    const duplicate=[...selection];duplicate[1]=selection[0]
    const foreign=[...selection];foreign[1]={expenseId:expenseId('historic',1),expectedRevision:1}
    for(const bad of [wrong,duplicate,foreign,[{expenseId:selection[0].expenseId,expectedRevision:'1'}]]) {
      await assert.rejects(seal(id,bad),/settlement_selection_conflict/)
    }
    await assert.rejects(seal(id,selection,1,1),/invalid_settlement_balances/)
    // During assembly NEW is unsealed. A second trigger exercises the guard
    // directly with the right expense ID and a wrong, missing or oversized slot.
    for (const position of ['1','NULL','150']) {
      await db.prepare(`CREATE TRIGGER fixture_invalid_position AFTER INSERT ON settlement_rounds BEGIN
        UPDATE expenses SET settlement_round_id=NEW.id, round_position=${position}
        WHERE id=json_extract(NEW.selection,'$[0].expenseId'); END`).run()
      await assert.rejects(seal(id,selection),/expense_round_assignment_forbidden/)
      await db.prepare('DROP TRIGGER fixture_invalid_position').run()
    }
    // Fail a later assignment inside the trigger and verify all earlier
    // assignments and all side effects roll back before an explicit retry.
    await db.prepare(`CREATE TRIGGER fail_late_assignment BEFORE UPDATE OF settlement_round_id ON expenses
      WHEN NEW.round_position=50 BEGIN SELECT RAISE(ABORT,'fixture_late_assignment'); END`).run()
    await assert.rejects(seal(id,selection),/fixture_late_assignment/)
    for(const table of ['settlement_rounds','settlement_audit','calculation_versions']){
      assert.equal(await db.prepare('SELECT count(*) AS n FROM '+table+' WHERE room_id=?').bind(id).first('n'),0)
    }
    assert.equal(await db.prepare('SELECT count(*) AS n FROM expenses WHERE room_id=? AND (settlement_round_id IS NOT NULL OR round_position IS NOT NULL)').bind(id).first('n'),0)
    await db.prepare('DROP TRIGGER fail_late_assignment').run()
    const raced=await Promise.allSettled([seal(id,selection),seal(id,selection)])
    assert.equal(raced.filter(result=>result.status==='fulfilled').length,1)
    const assigned=await db.prepare('SELECT id,revision FROM expenses WHERE room_id=? AND settlement_round_id=? ORDER BY round_position')
      .bind(id,id+'-1').all()
    assert.deepEqual(assigned.results.map(row=>({expenseId:row.id,expectedRevision:row.revision})),selection)
    assert.equal(await db.prepare('SELECT max(round_position) AS n FROM expenses WHERE room_id=?').bind(id).first('n'),size-1)
    assert.equal(await db.prepare('SELECT count(*) AS n FROM settlement_audit WHERE room_id=?').bind(id).first('n'),1)
    assert.equal(await db.prepare('SELECT finalized_count FROM calculation_versions WHERE room_id=?').bind(id).first('finalized_count'),size)
    await assert.rejects(db.prepare('UPDATE expenses SET round_position=0 WHERE id=?').bind(selection[0].expenseId).run(),/history_immutable/)
  }
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results,[])
  console.log('PASS upgraded 101 ascending / 150 reversed choices, both allocation policies, old sealed rows, rollback, competing finalizers and immutable history.')
} finally { await mf.dispose() }
