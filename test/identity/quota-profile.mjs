import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import process from 'node:process'
import { URL } from 'node:url'

const origin = process.argv[2]
assert.equal(new URL(origin).hostname, '127.0.0.1', 'Use a disposable metered Worker')
const observations = []
let second = Math.floor(Date.now()/1000)-600
async function call(action, path, method = 'GET', actor, data, expected = 200, extra) {
  const response = await globalThis.fetch(origin + path, {
    method, headers: {
      Origin: origin, 'Content-Type': 'application/json', 'X-Test-Capacity': '1', 'X-Test-SQL-Profile': '1',
      'X-Test-Session-Clock': String(second), 'X-SplitParty-Finance': 'expense-allocation-v4',
      ...(actor && { Cookie: actor }), ...extra,
    }, ...(data && { body: JSON.stringify(data) }),
  })
  const body = await response.json()
  assert.ok((Array.isArray(expected) ? expected : [expected]).includes(response.status), action + ': ' + JSON.stringify(body))
  const meter = JSON.parse(response.headers.get('X-Test-Capacity'))
  assert.ok(meter.sqlProfile)
  observations.push({ action, status: response.status, ...(body.error && { code: body.error.code }), ...meter })
  return { body, cookie: response.headers.get('set-cookie')?.split(';')[0] }
}
const session = async label => (await call(label,'/api/session','POST',undefined,undefined,201)).cookie
await call('idle cron', '/__test-capacity-cleanup', 'POST')
const owner = await session('create session'), member = await session('create session')
const created = (await call('create room','/api/rooms','POST',owner,{ name:'Profile workload',displayName:'Owner' },201)).body
const root = '/api/rooms/' + created.room.id
const token = new URL(created.invitationUrl).hash.slice(1)
const join = (await call('join','/api/invitations/join','POST',member,{token,displayName:'Member'},201)).body
const profileIds = [created.room.participantId, join.participantId]
for (let i=0;i<13;i++) {
  const result = await call('add profile', root+'/participants','POST',owner,{displayName:'Guest '+i},201)
  profileIds.push(result.body.id)
}
const members = { 'X-Membership-Version': '0', 'X-Roster-Version': String((await call('room details',root,'GET',owner)).body.room.rosterVersion) }
const expensePath = root + '/expenses'
const fields = { description:'Expense',amount:1500,payerId:profileIds[0],consumerIds:profileIds }
const added = (await call('create expense',expensePath,'POST',owner,fields,201,members)).body.expense
const detail = expensePath+'/'+added.id
await call('stale edit',detail,'PATCH',owner,{...fields,expectedRevision:2},409,members)
await call('unchanged edit',detail,'PATCH',owner,{...fields,expectedRevision:1},200,members)
await call('amount edit',detail,'PATCH',owner,{...fields,amount:3000,expectedRevision:1},200,members)
await call('roster edit',detail,'PATCH',owner,{...fields,consumerIds:profileIds.slice(0,8),expectedRevision:2},200,members)
const pending = (await call('create draft',expensePath,'POST',owner,fields,201,members)).body.expense
await call('delete pending expense',expensePath+'/'+pending.id,'DELETE',owner,{expectedRevision:1},200,members)
const selection = [{ expenseId:added.id,expectedRevision:3 }]
await call('finalize',root+'/settlements','POST',owner,{confirmed:true,selection},201,members)
await call('repeat finalize',root+'/settlements','POST',owner,{confirmed:true,selection},409,members)
await call('invalid credential invitation','/api/invitations/preview','POST',owner,{token:'a'.repeat(43),versioned:true},404)
await call('no session on read',root,'GET',undefined,undefined,401)
await call('initial room read',root,'GET',member)
second += 10
await call('elapsed session room read',root,'GET',member)
await call('same second room read',root,'GET',member)
await call('read-only allowance', '/api/rooms/allowance','GET',member)
const {body:{guestId}} = await call('landing session','/api/session','GET',member)
const {body:{rooms}} = await call('landing memberships','/api/rooms','GET',member)
const {body:allowance} = await call('landing allowance','/api/rooms/allowance','GET',member)
const {body:former} = await call('landing former first page','/api/rooms/former','GET',member)
const {body:bootstrap} = await call('composed landing spike','/__test-capacity-landing','GET',member)
assert.deepEqual(bootstrap, {guestId,roomIds:rooms.map(room=>room.id),allowance,former})
await call('composed landing without session','/__test-capacity-landing','GET',undefined,undefined,401)
await call('manual delete',root+'/delete','POST',owner,undefined,[200,202])
for (let i=0;i<3;i++) {
  const clean = await call('cleanup or idle cron','/__test-capacity-cleanup','POST')
  if (!clean.body.steps) break
}
for (let n=0;n<10;n++) {
  const discard = await session('discarded room new guest')
  const {body:{room}} = await call('discarded room create','/api/rooms','POST',discard,{name:'Unused '+n,displayName:'Owner'},201)
  await call('discarded room delete','/api/rooms/'+room.id+'/delete','POST',discard,undefined,[200,202])
}
await call('final idle cron','/__test-capacity-cleanup','POST')
writeFileSync(process.argv[3], JSON.stringify(observations, null, 2))
