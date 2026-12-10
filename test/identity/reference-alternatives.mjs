import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import process from 'node:process'
import { convertV4MiniflareOptions, Miniflare } from 'miniflare'
import { unstable_splitSqlQuery } from 'wrangler'

// Compare equivalent read projections only. JSON-side checks do not replace the FK.
const result=[]
const mf=new Miniflare(convertV4MiniflareOptions({workers:[{name:'reads',modules:true,
  script:'export default {fetch(){return new Response()}}',compatibilityDate:'2026-11-23',d1Databases:{DB:'refs'}}]}))
try {
  const db=await mf.getD1Database('DB','reads')
  const q=(sql,...args)=>db.prepare(sql).bind(...args)
  const migration=async f=>db.batch(unstable_splitSqlQuery(readFileSync('migrations/'+f,'utf8')).map(s=>db.prepare(s)))
  const files=readdirSync('migrations').filter(f=>f.endsWith('.sql')).sort()
  const split=files.indexOf('0016_room_capacity.sql')
  for(const f of files.slice(0,split)) await migration(f)
  async function room(id,n) {
    const people=Array.from({length:n},(_,i)=>id+String(i).padStart(2,'0'))
    await db.batch([q('INSERT INTO guests VALUES (?,unixepoch())',id),
      q('INSERT INTO rooms(id,organizer_guest_id,name,created_at) VALUES (?,?,?,unixepoch())',id,id,id)])
    await db.batch(people.map((p,i)=>q(`INSERT INTO participants(id,room_id,guest_id,display_name,normalized_name,created_at,claimed_at)
      VALUES (?,?,?,?,?,unixepoch(),CASE WHEN ?=0 THEN unixepoch() END)`,p,id,i===0?id:null,p,p,i)))
    return people
  }
  const legacy=await room('historical',65)
  for(const f of files.slice(split)) await migration(f)
  assert.equal(await q("SELECT count(*) n FROM participants WHERE room_id='historical'").first('n'),65)
  assert.equal(await q('SELECT (1<<64) AS mask').first('mask'),0)
  result.push({legacyProfiles:legacy.length,sqliteSingleWordBit64:0})
  for(const [shape,tombs] of [['sparse',0],['dense',0],['mixed',0],['mixed',500]]) {
    const id=shape+tombs,people=await room(id,15)
    const used=new Map()
    async function populate(from,quantity,deleted) {
      const writes=[]
      for(let i=from;i<from+quantity;i++) {
        const eid=id+'e'+i
        const payer=people[deleted?13:0]
        const members=shape==='sparse'?[people[0]]:shape==='dense' ? people : people.filter((_,k)=>k<12 && ((i+k)%3===0))
        writes.push(q(`INSERT INTO expenses(id,room_id,description,amount,payer_id,consumer_ids,creator_id,last_actor_id,created_at,updated_at,revision,allocation_policy)
          VALUES (?,?,'test',1200,?,?,?,?,unixepoch(),unixepoch(),1,'payer_remainder_v1')`,eid,id,payer,JSON.stringify(members),people[0],people[0]))
        if(deleted) writes.push(q('UPDATE expenses SET revision=2,deleted_at=updated_at WHERE id=?',eid))
        else if(i%2===0) {
          const totals=new Map([[payer,1200]])
          members.forEach(p=>totals.set(p,(totals.get(p)??0)-1200/members.length))
          const balances=[...totals].map(([participantId,balance])=>({participantId,balance}))
          writes.push(q(`INSERT INTO settlement_rounds(id,room_id,sequence,finalizer_participant_id,finalizer_guest_id,finalized_at,selection,balances)
            VALUES (?,?,(SELECT coalesce(max(sequence),0)+1 FROM settlement_rounds WHERE room_id=?),?,?,unixepoch(),?,?)`,
          eid+'r',id,id,people[0],id,JSON.stringify([{expenseId:eid,expectedRevision:1}]),JSON.stringify(balances)))
        }
        used.set(eid,{payer,members,deleted,sealed:!deleted && i%2===0})
      }
      for(let i=0;i<writes.length;i+=40) await db.batch(writes.slice(i,i+40))
    }
    await populate(0,tombs,true);await populate(tombs,100,false)
    const metrics={}
    async function read(label,statement) {
      const r=await statement.all()
      const m=metrics[label]??={reads:0,calls:0,bytes:0}
      m.reads+=r.meta.rows_read;m.calls++;m.bytes+=Buffer.byteLength(JSON.stringify(r.results))
      return r.results
    }
    const coordinated=await read('oneRoomData',q('SELECT id,payer_id,consumer_ids,deleted_at,settlement_round_id FROM expenses WHERE room_id=?',id))
    const decoded=coordinated.map(e=>({...e,consumer_ids:JSON.parse(e.consumer_ids)}))
    for(const [j,p] of people.entries()) {
      const eligibility=(await read('eligibilityIndexed',q('SELECT NOT EXISTS(SELECT 1 FROM expense_participant_refs WHERE room_id=? AND participant_id=?) AS removable',id,p)))[0].removable
      const byJson=(await read('eligibilitySqlJson',q(`SELECT NOT EXISTS(SELECT 1 FROM expenses e WHERE e.room_id=? AND
        (payer_id=? OR (deleted_at IS NULL AND EXISTS(SELECT 1 FROM json_each(e.consumer_ids) WHERE value=?)))) AS removable`,id,p,p)))[0].removable
      const wanted=+![...used.values()].some(e=>e.payer===p || (!e.deleted && e.members.includes(p)))
      assert.equal(eligibility,wanted);assert.equal(byJson,wanted)
      assert.equal(+!decoded.some(e=>e.payer_id===p||(e.deleted_at===null && e.consumer_ids.includes(p))),wanted)
      for(const [view,clause] of [['pending','e.settlement_round_id IS NULL'],['finalized','e.settlement_round_id IS NOT NULL']]) {
        const byIndex=await read(view+'Indexed',q(`SELECT e.id FROM expense_participant_refs x JOIN expenses e ON e.room_id=x.room_id AND e.id=x.expense_id
          WHERE x.room_id=? AND x.participant_id=? AND e.deleted_at IS NULL AND ${clause} ORDER BY e.id`,id,p))
        const byJson=await read(view+'SqlJson',q(`SELECT e.id FROM expenses e WHERE room_id=? AND e.deleted_at IS NULL AND ${clause}
          AND (payer_id=? OR EXISTS(SELECT 1 FROM json_each(e.consumer_ids) WHERE value=?)) ORDER BY e.id`,id,p,p))
        const want=[...used.entries()].filter(([,e])=>!e.deleted && e.sealed===(view==='finalized') && (e.payer===p||e.members.includes(p))).map(([id])=>id).sort()
        assert.deepEqual(byIndex.map(e=>e.id),want)
        assert.deepEqual(byJson.map(e=>e.id),want)
        assert.deepEqual(decoded.filter(e=>e.deleted_at===null && (e.settlement_round_id!==null)===(view==='finalized')
          && (e.payer_id===p||e.consumer_ids.includes(p))).map(e=>e.id).sort(),want)
      }
      if(shape==='mixed' && tombs && j===13) assert.equal(eligibility,0,'tombstone-only payer is still referenced')
    }
    result.push({shape,tombs,metrics})
  }
  assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results,[])
  if(process.argv[2]) writeFileSync(process.argv[2],JSON.stringify(result,null,2))
  process.stdout.write('PASS reference projections, retained tombstone payer and legacy ordinal boundary\n')
} finally {await mf.dispose()}
