import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { writeFileSync } from 'node:fs'
import process from 'node:process'

// Both origins must be disposable metered-browser Workers on loopback.
const [base,candidate,output] = process.argv.slice(2)
const clock = String(Math.floor(Date.now()/1000)-30)
const results=[]
for (const [variant,origin] of [['baseline',base],['candidate',candidate]]) {
  assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/)
  const metrics=[]
  let cookie
  let intent={}
  async function request(label,path,method='GET',data,status=200) {
    const res=await globalThis.fetch(origin+path,{method,headers:{Origin:origin,'Content-Type':'application/json',
      'X-SplitParty-Finance':'expense-allocation-v4','X-Test-Capacity':'1','X-Test-Session-Clock':clock,...intent,
      ...(cookie?{Cookie:cookie}:{})},body:JSON.stringify(data)})
    const text=await res.text()
    assert.equal(res.status,status,label+' '+text)
    if (res.headers.has('Set-Cookie')) cookie=res.headers.get('Set-Cookie').split(';')[0]
    if(label) {
      const measured=res.headers.get('X-Test-Capacity')
      assert.ok(measured,'Missing test-only D1 metering')
      metrics.push({label,status,bytes:Buffer.byteLength(text),...JSON.parse(measured)})
    }
    return text?JSON.parse(text):null
  }
  async function probe(action,room) {
    const res=await globalThis.fetch(origin+'/__fixture',{method:'POST',body:JSON.stringify({action,room})})
    assert.equal(res.status,200)
    return res.json()
  }
  await request(null,'/api/session','POST',undefined,201)
  const {room}=await request(null,'/api/rooms','POST',{name:'No-op save fixture',displayName:'Owner'},201)
  const root='/api/rooms/'+room.id
  assert.equal((await request(null,'/api/rooms/allowance')).remaining,1)
  // Real API plus the same proposed edit counter on both Workers. Setup and control reads are outside the PATCH totals.
  await request(null,'/__test-capacity-budget-init','POST',{room:room.id,family:'flex'})
  try {
    await request(null,root+'/participants','POST',{displayName:'Participant'},201)
    const {participants,room:live}=await request(null,root)
    intent={'X-Membership-Version':String(live.membershipVersion),'X-Roster-Version':String(live.rosterVersion)}
    const input={description:'Shared lunch',amount:812,payerId:room.participantId,consumerIds:participants.map(p=>p.id).sort()}
    const {expense:inserted}=await request(null,root+'/expenses','POST',input,201)
    assert.equal(inserted.revision,1)
    const path=root+'/expenses/'+inserted.id
    const state=()=>probe('expense-state',room.id)
    const spent=async()=> (await probe('capacity-budget-status',room.id)).find(r=>r.family==='edit').spent
    const before=await state()
    assert.equal(await spent(),0)
    const {expense:noop}=await request('no-op',path,'PATCH',{...input,description:'  Shared lunch  ',
      consumerIds:[...input.consumerIds].reverse(),expectedRevision:1})
    const editSpendAfterNoop=await spent()
    const afterNoop=await state()
    if(variant==='candidate') {
      assert.deepEqual(noop,inserted)
      assert.deepEqual(afterNoop,before)
      assert.equal(editSpendAfterNoop,0)
    } else {
      assert.equal(noop.revision,2)
      assert.equal(editSpendAfterNoop,1)
    }
    const changed=(await request('changed',path,'PATCH',{...input,amount:813,expectedRevision:noop.revision})).expense
    assert.equal(changed.revision,noop.revision+1)
    assert.equal(changed.amount,813)
    const editSpendAfterChanged=await spent()
    assert.equal(editSpendAfterChanged,editSpendAfterNoop+1)
    const afterChange=await state()
    assert.deepEqual(afterChange.refs,before.refs)
    const stale=await request('stale',path,'PATCH',{...input,amount:813,expectedRevision:1},409)
    assert.equal(stale.error.code,'stale_expense_revision')
    assert.deepEqual(await state(),afterChange)
    assert.equal(await spent(),editSpendAfterChanged)
    const remaining=(await request(null,'/api/rooms/allowance')).remaining
    assert.equal(remaining,0)
    results.push({variant,proposedEditCounter:true,unchangedRevision:noop.revision,editSpendAfterNoop,
      changedRevision:changed.revision,editSpendAfterChanged,staleStatus:409,remaining,refs:afterChange.refs.length,metrics})
  } finally {
    await request(null,'/__test-capacity-budget-remove','POST',{room:room.id})
    await request(null,root+'/delete','POST')
  }
}
writeFileSync(output,JSON.stringify(results,null,2))
process.stdout.write('PASS canonical no-op, changed and stale PATCH with direct state and allowance/counter checks\n')
