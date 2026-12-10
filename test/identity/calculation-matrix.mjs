import assert from 'node:assert/strict'
import {Buffer} from 'node:buffer'
import {createHash} from 'node:crypto'
import console from 'node:console'
import {readFileSync,readdirSync,writeFileSync} from 'node:fs'
import {dirname,join,resolve} from 'node:path'
import process from 'node:process'
import {createRequire} from 'node:module'
const require=createRequire(resolve('package.json'))
const {Miniflare,convertV4MiniflareOptions}=require('miniflare')
const {unstable_splitSqlQuery}=require('wrangler')
const {build}=require('esbuild')
const [source,output,variant,plan,distribution]=process.argv.slice(2)
assert.ok(source&&output&&['base','current'].includes(variant))
const plans={
  'sealed-first':`FROM expenses e INDEXED BY expenses_by_round CROSS JOIN expense_participant_refs x CROSS JOIN settlement_rounds r
    WHERE e.room_id=? AND e.settlement_round_id IS NOT NULL AND x.room_id=e.room_id
      AND x.participant_id=(SELECT id FROM viewer) AND x.expense_id=e.id
      AND r.id=e.settlement_round_id AND r.room_id=e.room_id AND r.sealed=1`,
  'refs-first':`FROM viewer CROSS JOIN expense_participant_refs x CROSS JOIN expenses e CROSS JOIN settlement_rounds r
    WHERE x.room_id=? AND x.participant_id=viewer.id AND e.id=x.expense_id AND e.room_id=x.room_id
      AND e.settlement_round_id IS NOT NULL AND r.id=e.settlement_round_id AND r.room_id=e.room_id AND r.sealed=1`,
}
assert.ok(!plan || plan==='shipped' || Object.hasOwn(plans,plan))
// Compile a separate in-memory fixture for forced-plan comparisons. The
// application SQL and the full Worker path are used verbatim in normal runs.
const plugins=Object.hasOwn(plans,plan)?[{name:'isolated-cold-plan',setup(builder){
  builder.onLoad({filter:/[\\/]worker[\\/]calculation-store\.ts$/},({path})=>{
    const original=readFileSync(path,'utf8')
    const selected=/FROM expense_participant_refs x\s+JOIN expenses e ON e.room_id=x.room_id AND e.id=x.expense_id\s+JOIN settlement_rounds r ON r.room_id=e.room_id AND r.id=e.settlement_round_id AND r.sealed=1\s+WHERE x.room_id=\? AND x.participant_id=\(SELECT id FROM viewer\)/
    assert.ok(selected.test(original),'Cold query changed; recheck the experiment')
    return {contents:original.replace(selected,plans[plan]),loader:'ts',resolveDir:dirname(path)}
  })
}}]:[]
const script=(await build({entryPoints:[join(source,'test/identity/worker.ts')],bundle:true,write:false,format:'esm',
  platform:'neutral',external:['node:*'],plugins})).outputFiles[0].text
const mf=new Miniflare(convertV4MiniflareOptions({workers:[{name:'calc',modules:true,script,compatibilityDate:'2026-11-23',compatibilityFlags:['nodejs_als'],bindings:{ALLOW_LOCAL_HTTP:'true'},d1Databases:{DB:'calcmatrix'}}]}))
const clock=Math.floor(Date.now()/1000)-30
const raw=[]
try {
 const db=await mf.getD1Database('DB','calc')
 for (const name of readdirSync(join(source,'migrations')).filter(s=>s.endsWith('.sql')).sort()){
   await db.batch(unstable_splitSqlQuery(readFileSync(join(source,'migrations',name),'utf8')).map(q=>db.prepare(q)))
 }
 const origin='http://127.0.0.1'
 async function guest(){
   const response=await mf.dispatchFetch(origin+'/api/session',{method:'POST',headers:{Origin:origin,'X-Test-Capacity':'1','X-Test-Session-Clock':String(clock)}})
   assert.equal(response.status,201,await response.clone().text())
   return {id:(await response.json()).guestId,cookie:response.headers.get('Set-Cookie').split(';')[0]}
 }
 let serial=0
 const uuid=()=> '00000000-0000-4000-8000-'+String(++serial).padStart(12,'0')
 for(const tombstones of [0,100,500]) for(const density of distribution==='rare'?['rare']:['sparse','dense']){
  const room=uuid(), ids=Array.from({length:15},uuid),actors=await Promise.all([guest(),guest(),guest(),guest()])
  await db.prepare('INSERT INTO rooms(id,organizer_guest_id,name,created_at) VALUES (?,?,?,unixepoch())').bind(room,actors[0].id,'Test').run()
  await db.batch(ids.map((id,i)=>db.prepare('INSERT INTO participants(id,room_id,guest_id,display_name,normalized_name,created_at,claimed_at) VALUES(?,?,?,?,?,unixepoch(),CASE WHEN ?<3 THEN unixepoch() END)').bind(id,room,i<3?actors[i].id:null,i===0?'P"0 Іра':'P'+i,'p'+i,i)))
  const add=(id,consumers)=>db.prepare("INSERT INTO expenses(id,room_id,description,amount,payer_id,consumer_ids,creator_id,last_actor_id,created_at,updated_at,revision,allocation_policy) VALUES(?,?,'Expense',1500,?,?,?,?,unixepoch(),unixepoch(),1,'payer_remainder_v1')").bind(id,room,ids[0],JSON.stringify(consumers),ids[0],ids[0])
  for(let i=0;i<tombstones;i+=25){
    await db.batch(Array.from({length:Math.min(tombstones-i,25)},()=>{const id=uuid();return [add(id,[ids[0]]),db.prepare('UPDATE expenses SET deleted_at=unixepoch(),revision=revision+1 WHERE id=?').bind(id)]}).flat())
  }
  let cache=[]
  const labels=['owner','consumer','former','outsider']
  async function visit(phase){
    for(const [i,actor] of actors.entries())for(const test of ['changed','cold','warm']){
      if(test==='changed'&&(!cache[i]||phase==='empty'))continue
      const known=cache[i]||cache[0]
      const attach=test!=='cold'&&!!known&&variant==='current'
      const url=origin+'/api/rooms/'+room+'/calculations'+(attach?'?knownCalculation='+[known.participantId,known.revision,known.rosterVersion].join('.'):'')
      const res=await mf.dispatchFetch(url,{headers:{Cookie:actor.cookie,'X-SplitParty-Finance':'expense-allocation-v4','X-Test-Capacity':'1','X-Test-Session-Clock':String(clock)}})
      const body=await res.text(),view=JSON.parse(body),m=JSON.parse(res.headers.get('X-Test-Capacity'))
      assert.equal(res.status,i===3?404:200,body)
      if(i<3){
        assert.equal(view.participantId,ids[i])
        assert.equal(view.pendingInvolvement,['pending','mixed'].includes(phase)&&(density==='dense'||i===0||(density==='rare'&&i===1&&phase==='pending')))
        if(test==='warm'&&variant==='current')assert.equal(view.pairs,null)
        if(test==='cold')cache[i]=view
      }
      raw.push({variant,plan:plan??'shipped',tombstones,density,phase,actor:labels[i],test,...m,httpBytes:Buffer.byteLength(body),
        digest:createHash('sha256').update(body).digest('hex'),status:res.status,thin:view.pairs===null})
    }
  }
  await db.prepare("UPDATE participants SET display_name=display_name || ' updated' WHERE id=?").bind(ids.at(-1)).run()
  await visit('roster-renamed')
  await visit('empty')
  const items=Array.from({length:100},uuid)
  const consumers=i=>density==='dense'?ids:density==='rare'&&i===0?[ids[1]]:[ids[0]]
  await db.batch(items.map((id,i)=>add(id,consumers(i))))
  await db.prepare("UPDATE participants SET membership_state='left',membership_version=membership_version+1,lifecycle_actor_id=id WHERE id=?").bind(ids[2]).run()
  await visit('pending')
  for(const [index,phase] of ['mixed','sealed'].entries()){
    const net=new Map()
    for(let i=index*50;i<index*50+50;i++){
      const people=consumers(i)
      net.set(ids[0],(net.get(ids[0])??0)+1500)
      for(const person of people)net.set(person,(net.get(person)??0)-1500/people.length)
    }
    const balances=[...net].map(([participantId,balance])=>({participantId,balance}))
    const selection=items.slice(index*50,index*50+50).map(expenseId=>({expenseId,expectedRevision:1}))
    await db.prepare('INSERT INTO settlement_rounds(id,room_id,sequence,finalizer_participant_id,finalizer_guest_id,finalized_at,selection,balances) VALUES(?,?,?,?,?,unixepoch(),?,?)').bind(uuid(),room,index+1,ids[0],actors[0].id,JSON.stringify(selection),JSON.stringify(balances)).run()
    await visit(phase)
  }
  writeFileSync(output,JSON.stringify(raw))
 }
 console.log(raw.length+' calculation GETs checked')
} finally {await mf.dispose()}
