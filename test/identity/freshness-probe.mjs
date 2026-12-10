// Compare a receipt prediction with peer changes against a disposable local Worker.
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { writeFileSync } from 'node:fs'
import process from 'node:process'

const [origin, output] = process.argv.slice(2)
assert.match(origin,/^http:\/\/127\.0\.0\.1:\d+$/)
const raw=[]
let phase='setup'
async function request(actor,path,method='GET',data,status=200) {
  const res=await globalThis.fetch(origin+path,{method,headers:{Origin:origin,
    'Content-Type':'application/json','X-SplitParty-Finance':'expense-allocation-v4','X-Test-Capacity':'1',
    ...(actor && {Cookie:actor.cookie}),...actor?.intent},body:JSON.stringify(data)})
  const body=await res.text()
  assert.equal(res.status,status,phase+' '+path+' '+body)
  raw.push({phase,method,status,path:path.split('?')[0].replace(/[0-9a-f-]{36}/g,'id'),bytes:Buffer.byteLength(body),...JSON.parse(res.headers.get('X-Test-Capacity'))})
  return {body:body ? JSON.parse(body) : null,cookie:res.headers.get('Set-Cookie')?.split(';')[0]}
}
const owner=await request(null,'/api/session','POST',undefined,201)
const peer=await request(null,'/api/session','POST',undefined,201)
const {room,joinCode}=(await request(owner,'/api/rooms','POST',{name:'Freshness probe',displayName:'Owner'},201)).body
const join=(await request(peer,'/api/invitations/join','POST',{code:joinCode,displayName:'Peer'},201)).body
const root='/api/rooms/'+room.id
const stamp='/__test-capacity-freshness?room='+room.id
const list=root+'/expenses'
const snap=list+'?include=active'
const draft={amount:100,payerId:room.participantId,consumerIds:[join.participantId],description:'Receipt'}
async function intents() {
  for (const actor of [owner,peer]) {
    const {room:r}=(await request(actor,root)).body
    actor.intent={'X-Membership-Version':String(r.membershipVersion),'X-Roster-Version':String(r.rosterVersion)}
  }
}
await intents()
const add=async(actor)=>(await request(actor,list,'POST',draft,201)).body.expense
const subject=await add(owner)
let finalizable=await add(owner)
for (const action of ['none','peerCreate','peerEdit','peerDelete','peerFinalize','peerRename','peerProfile','peerClose','revoked']) {
  phase=action
  const prior=(await request(peer,stamp)).body
  if(action==='revoked') {
    await request(peer,'/api/session','DELETE',undefined,204)
    await request(peer,stamp,'GET',undefined,401)
    await request(peer,snap,'GET',undefined,401)
    break
  }
  await add(peer)
  const prediction={...prior,revisions:prior.revisions+1}
  if(action==='peerCreate') await add(owner)
  if(action==='peerEdit') finalizable=(await request(owner,list+'/'+finalizable.id,'PATCH',{...draft,amount:101,expectedRevision:finalizable.revision})).body.expense
  if(action==='peerDelete') await request(owner,list+'/'+subject.id,'DELETE',{expectedRevision:subject.revision})
  if(action==='peerFinalize') await request(owner,root+'/settlements','POST',{selection:[{expenseId:finalizable.id,expectedRevision:finalizable.revision}],confirmed:true},201)
  if(action==='peerRename') await request(owner,root+'/rename','POST',{name:'Changed',actorVersion:prior.details.room.membershipVersion,nameRevision:prior.details.room.nameRevision})
  if(action==='peerProfile') await request(owner,root+'/participants','POST',{displayName:'Free'},201)
  if(action==='peerClose') {
    const {expenses}=(await request(owner,snap)).body
    await request(owner,root+'/settlements','POST',{selection:expenses.map(e=>({expenseId:e.id,expectedRevision:e.revision})),confirmed:true},201)
    await request(owner,root+'/close','POST')
  }
  const current=(await request(peer,stamp)).body
  const matched=JSON.stringify(current)===JSON.stringify(prediction)
  assert.equal(matched,action==='none')
  const full=(await request(peer,snap)).body
  assert.equal(current.finalized,full.finalizedCount)
  assert.deepEqual(current.details,full.details)
  raw.at(-1).matched=matched
  if(action==='peerProfile') await intents()
}
writeFileSync(output,JSON.stringify(raw))
