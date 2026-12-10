// Compare both deployed read contracts on the same committed rows and local metered Worker.
// Usage: node test/identity/history-meter.mjs PORT > history-meter.json
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import console from 'node:console'
import process from 'node:process'
import { gzipSync } from 'node:zlib'

const port = Number(process.argv[2])
assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535)
const origin = 'http://127.0.0.1:'+port
const clock = Math.floor(Date.now()/1000)-30
async function call(path,cookie,body,expected=200) {
  const response = await globalThis.fetch(origin+path,{method:body===undefined?'GET':'POST',
    headers:{Origin:origin,'X-Test-Capacity':'1','X-Test-Session-Clock':String(clock),
      'Content-Type':'application/json','X-SplitParty-Finance':'expense-allocation-v4',...(cookie && {Cookie:cookie})},
    ...(body==null ? {} : {body:JSON.stringify(body)})})
  const raw = await response.text()
  assert.equal(response.status,expected,path+' '+raw)
  return {data:JSON.parse(raw),cookie:response.headers.get('set-cookie')?.split(';')[0],cost:{
    ...JSON.parse(response.headers.get('x-test-capacity')),rawBytes:Buffer.byteLength(raw),localGzipBytes:gzipSync(raw).length}}
}

const results=[]
for (const groups of [[100],Array.from({length:10},(_,i)=>i%2?19:1),Array(100).fill(1)]) {
  const owner = (await call('/api/session',undefined,null,201)).cookie
  const peer = (await call('/api/session',undefined,null,201)).cookie
  const {room,joinCode} = (await call('/api/rooms',owner,{name:'Room',displayName:'Owner'},201)).data
  await call('/api/invitations/join',peer,{code:joinCode,displayName:'Peer'},201)
  const root = '/api/rooms/'+room.id
  for (let i=2;i<15;i++) await call(root+'/participants',owner,{displayName:'Person '+i},201)
  const {participants} = (await call(root,owner)).data
  const ids = participants.map(p=>p.id)
  let previous = 0
  for (const size of groups) {
    const selection=[]
    for (let i=0;i<size;i++) {
      const {expense}= (await call(root+'/expenses',owner,{description:'Shared meal',amount:1203,payerId:room.participantId,consumerIds:ids},201)).data
      selection.push({expenseId:expense.id,expectedRevision:expense.revision})
    }
    await call(root+'/settlements',peer,{selection,confirmed:true},201)
    previous+=size
    assert.ok(previous<=100)
  }
  const history = root+'/expenses?include=active'
  const cold = await call(history+'&pairedHistory=1',owner)
  assert.equal(cold.data.rounds.length,groups.length)
  assert.deepEqual(cold.data.rounds.map(round=>round.expenseCount),groups)
  assert.equal(cold.data.finalized.length,100)
  for (const [caseName,hint] of [['changed',100-groups.at(-1)],['warm',100]]) {
    const url = history+'&knownFinalized='+hint
    const legacy=await call(url,owner)
    const paired=await call(url+'&pairedHistory=1',owner)
    assert.deepEqual(legacy.data.rounds,cold.data.rounds)
    if (hint===100) assert.deepEqual([paired.data.rounds,paired.data.finalized],[null,null])
    else assert.deepEqual(paired.data,cold.data)
    results.push({case:caseName,groupCount:groups.length,groupSizes:groups,profiles:ids.length,finalized:previous,
      legacy:legacy.cost,paired:paired.cost})
  }
}
console.log(JSON.stringify(results,null,2))
