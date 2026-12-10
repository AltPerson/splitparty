// Dedicated disposable Worker from metered-browser.mjs. No live origins accepted.
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import process from 'node:process'
import { Buffer } from 'node:buffer'

const [origin, output] = process.argv.slice(2)
assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/)
const clock = String(Math.floor(Date.now()/1000)-60)
const raw = []
let fixture, phase
async function request(path,actor,method='GET',data,status=200) {
  const res = await globalThis.fetch(origin+path,{method,headers:{Origin:origin,'Content-Type':'application/json',
    'X-SplitParty-Finance':'expense-allocation-v4','X-Test-Capacity':'1','X-Test-Session-Clock':clock,
    ...(actor?.cookie && {Cookie:actor.cookie}),...actor?.intent},body:JSON.stringify(data)})
  const body = await res.text()
  assert.equal(res.status,status,path+' '+body)
  raw.push({fixture,phase,method,path:path.split('?')[0].replace(/[0-9a-f-]{36}/g,'id'),status,
    bytes:Buffer.byteLength(body),...JSON.parse(res.headers.get('X-Test-Capacity'))})
  return {data:JSON.parse(body),cookie:res.headers.get('Set-Cookie')?.split(';')[0]}
}
const codes = (room)=>({'X-Membership-Version':String(room.membershipVersion),'X-Roster-Version':String(room.rosterVersion)})
for (const size of [4,15]) for (const dense of [false,true]) {
  fixture=size+'-'+(dense?'dense':'sparse')
  phase='setup'
  const owner=await request('/api/session',null,'POST',undefined,201)
  const {room}=(await request('/api/rooms',owner,'POST',{name:fixture,displayName:'Owner'},201)).data
  const root='/api/rooms/'+room.id
  for(let i=1;i<size;i++) await request(root+'/participants',owner,'POST',{displayName:'P '+i},201)
  const {participants,room:live}=(await request(root,owner)).data
  owner.intent=codes(live)
  const ids=dense?participants.map(p=>p.id):[room.participantId]
  const items=[]
  for(let i=0;i<100;i++) items.push((await request(root+'/expenses',owner,'POST',{amount:10000,
    payerId:room.participantId,consumerIds:ids,description:'Expense '+i},201)).data.expense)
  for (const count of [0,50,100]) {
    phase='sealed-'+count
    if (count) await request(root+'/settlements',owner,'POST',{confirmed:true,
      selection:items.slice(count-50,count).map(e=>({expenseId:e.id,expectedRevision:e.revision}))},201)
    const snapshot=(await request(root+'/expenses?include=active',owner)).data
    assert.equal(snapshot.finalizedCount,count)
    assert.equal(snapshot.expenses.length,100-count)
    assert.equal(snapshot.details.participants.filter(p=>p.canRemove).length,dense?0:size-1)
    const graph=(await globalThis.fetch(origin+'/__fixture',{method:'POST',body:JSON.stringify({action:'calculator-graph',room:room.id})})).json()
    const refs=(await graph).expense_participant_refs
    assert.equal(refs,100*ids.length)
    raw.at(-1).cardinality={refs,removable:dense?0:size-1,roster:size,pending:100-count,sealed:count}
    await request(root+'/calculations',owner)
  }
  phase='purge'
  const deleted=await globalThis.fetch(origin+root+'/delete',{method:'POST',headers:{Origin:origin,Cookie:owner.cookie,'X-Test-Capacity':'1'}})
  assert.ok(deleted.ok)
  const outcome=await deleted.text()
  raw.push({fixture,phase,method:'POST',path:'delete',status:deleted.status,bytes:Buffer.byteLength(outcome),...JSON.parse(deleted.headers.get('X-Test-Capacity'))})
  if(JSON.parse(outcome).purgePending) {
    let rooms=0
    for(let i=0;i<10 && !rooms;i++) rooms+=(await request('/__test-capacity-cleanup',null,'POST')).data.rooms
    assert.equal(rooms,1)
  }
  writeFileSync(output,JSON.stringify(raw))
}
