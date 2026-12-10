// Compare the same authorized, paced HTTP requests on two checkouts using fresh local D1.
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import process from 'node:process'
import { Buffer } from 'node:buffer'
import { createDirectRuntime } from './direct-runtime.mjs'

const runtime = await createDirectRuntime(mkdtempSync(join(tmpdir(), 'splitparty-free-sync-')))
const origin = 'http://127.0.0.1'
let clock = Math.floor(Date.now() / 1000) + 120
const samples = []
async function request(path, { actor, data, method = 'GET', status = 200, headers, label } = {}) {
  const start = performance.now()
  const response = await runtime.dispatchFetch(origin + path, {method, headers:{
    Origin:origin, 'Content-Type':'application/json', 'X-SplitParty-Finance':'expense-allocation-v4',
    'X-Test-Capacity':'1', 'X-Test-Session-Clock':String(clock++),
    ...(actor && {Cookie:actor.cookie, 'X-Expected-Guest-Id':actor.guestId}), ...headers,
  }, ...(data && {body:JSON.stringify(data)})})
  const text = await response.text()
  const elapsed = performance.now() - start
  assert.equal(response.status, status, label ?? path.split('/').at(-1))
  const body = JSON.parse(text)
  if (label) {
    const meter = JSON.parse(response.headers.get('X-Test-Capacity'))
    assert.equal(meter.attempts, meter.covered)
    samples.push({ label, returned:'baseRevision' in body ? 'delta' : 'full',
      reads:meter.reads, writes:meter.writes, bytes:Buffer.byteLength(text), elapsedMs:Math.round(elapsed * 100)/100 })
  }
  return {body, cookie:response.headers.get('Set-Cookie')?.split(';')[0]}
}
async function guest() {
  const {body,cookie} = await request('/api/session',{method:'POST',status:201})
  return {cookie,guestId:body.guestId}
}
async function sample(stableReferences) {
  const owner = await guest()
  const {body:created} = await request('/api/rooms',{actor:owner,method:'POST',status:201,data:{name:'Quota sample',displayName:'Owner'}})
  const root = '/api/rooms/' + created.room.id
  const token = created.invitationUrl.split('#')[1]
  const participants = [created.room.participantId]
  let viewer
  for (let i=1; i<14; i++) {
    viewer = await guest()
    const {body} = await request('/api/invitations/join',{actor:viewer,method:'POST',status:201,data:{token,displayName:'Guest '+i}})
    participants.push(body.participantId)
  }
  const {body:free} = await request(root+'/participants',{actor:owner,method:'POST',status:201,data:{displayName:'Free'}})
  const path=root+'/expenses?include=active'
  const {body:first} = await request(path,{actor:owner})
  const headers={'X-Membership-Version':String(first.details.room.membershipVersion),'X-Roster-Version':String(first.details.room.rosterVersion)}
  const base={description:'Sample',amount:1500,payerId:participants[0],consumerIds:stableReferences ? [...participants,free.id] : participants}
  let current
  for(let i=0; i<50; i++) current=(await request(root+'/expenses',{actor:owner,method:'POST',status:201,data:base,headers})).body.expense
  const {body:initial} = await request(path,{actor:viewer})
  let revision=initial.syncRevision
  let removable=initial.details.participants.find(p=>p.id===free.id).canRemove
  async function edit(description,consumerIds,label) {
    const {body} = await request(root+'/expenses/'+current.id,{actor:owner,method:'PATCH',headers,
      data:{...base,description,consumerIds,expectedRevision:current.revision}})
    current=body.expense
    const {body:value} = await request(path+'&since='+revision+'&free='+Number(removable),{actor:viewer,label})
    if ('baseRevision' in value) {
      assert.equal(value.baseRevision,revision)
      assert.equal(value.change.id,current.id)
      assert.equal(value.change.revision,current.revision)
    } else removable=value.details.participants.find(p=>p.id===free.id).canRemove
    revision=value.syncRevision
    const {body:full} = await request(path,{actor:viewer})
    assert.equal(removable,full.details.participants.find(p=>p.id===free.id).canRemove)
    assert.equal(revision,full.syncRevision)
  }
  for (let i=0; i<10; i++) await edit('Edit '+i,base.consumerIds,stableReferences ? 'other reference' : 'unused free profile')
  if (!stableReferences) {
    await edit('First reference',[...participants,free.id],'acquire first reference')
    await edit('Last reference removed',participants,'release last reference')
  }
}
try {
  await runtime.applyMigrations()
  await runtime.start(['ALLOW_LOCAL_HTTP:true','ROOM_DAILY_CREATION_LIMIT:5'])
  await sample(false)
  await sample(true)
  writeFileSync(process.argv[2], JSON.stringify(samples,null,2)+'\n')
} finally {
  await runtime.dispose()
}
