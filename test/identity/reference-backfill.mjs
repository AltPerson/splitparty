import assert from 'node:assert/strict'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import process from 'node:process'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'

const migration = '0025_participant_reference_key.sql'
const sql = file => unstable_splitSqlQuery(readFileSync('migrations/'+file,'utf8'))
const mf = new Miniflare(convertV4MiniflareOptions({workers:[{name:'backfill',modules:true,
  script:'export default {fetch(){return new Response()}}',compatibilityDate:'2026-11-23',d1Databases:{DB:'pass3-backfill'}}]}))
try {
  const db=await mf.getD1Database('DB','backfill')
  const apply=stmts=>db.batch(stmts.map(s=>db.prepare(s)))
  for(const file of readdirSync('migrations').filter(f=>f.endsWith('.sql')&&f<migration).sort()) await apply(sql(file))
  for(const room of ['dense','sparse']) {
    await db.batch([
      db.prepare('INSERT INTO guests VALUES (?,unixepoch())').bind(room),
      db.prepare('INSERT INTO rooms(id,organizer_guest_id,name,created_at) VALUES (?,?,?,unixepoch())').bind(room,room,room),
    ])
    const ids=Array.from({length:15},(_,i)=>room+String(i).padStart(2,'0'))
    await db.batch(ids.map((id,i)=>db.prepare(`INSERT INTO participants(id,room_id,guest_id,display_name,normalized_name,created_at,claimed_at)
      VALUES (?,?,?,?,?,unixepoch(),CASE WHEN ?=0 THEN unixepoch() END)`).bind(id,room,i?null:room,id,id,i)))
    await db.batch(Array.from({length:100},(_,i)=>db.prepare(`INSERT INTO expenses(id,room_id,description,amount,payer_id,consumer_ids,creator_id,last_actor_id,
        created_at,updated_at,revision,allocation_policy) VALUES (?,?,'Expense',1500,?,?,?,?,unixepoch(),unixepoch(),1,'payer_remainder_v1')`)
      .bind(room+i,room,ids[0],JSON.stringify(room==='dense'?ids:ids.slice(0,1)),ids[0],ids[0])))
  }
  const projection=db.prepare('SELECT * FROM expense_participant_refs ORDER BY 1,2,3')
  const before=(await projection.all()).results
  assert.equal(before.length,1600)
  const statements=sql(migration)
  const results=await apply(statements)
  assert.deepEqual((await projection.all()).results,before)
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results,[])
  writeFileSync(process.argv[2],JSON.stringify({preservedRefs:before.length,statements:results.map((r,i)=>({sql:statements[i],...r.meta}))}))
} finally { await mf.dispose() }
