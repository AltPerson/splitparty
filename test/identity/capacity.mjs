import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import console from 'node:console'
import { gzipSync } from 'node:zlib'
import { URL } from 'node:url'

export async function testCapacity({create, send, expectResponse, expectError}) {
  const post = (guest,data) => ({method:'POST',cookie:guest?.cookie,data})
  const json = async (path,status,opts) => (await expectResponse(path,status,opts)).json()
  const fixture = (action,room,status=204) => status===204
    ? expectResponse('/__fixture',status,post(undefined,{action,room}))
    : json('/__fixture',status,post(undefined,{action,room}))
  const open = (guest,name) => json('/api/rooms',201,post(guest,{name,displayName:'Owner'}))
  const token = (room) => new URL(room.invitationUrl).hash.slice(1)
  const get = (guest) => ({cookie:guest.cookie})
  const owner=await create()
  const other=await create()
  const traveller=await create()
  const a=await open(owner,'Capacity room')
  const b=await open(other,'Live neighbor')
  const owned=await open(traveller,'Owned and foreign')
  const root='/api/rooms/'+a.room.id
  const foreign=(room,name) => send('/api/invitations/join',post(traveller,{token:token(room),displayName:name}))
  const race=await Promise.all([foreign(a,'Traveller'),foreign(b,'Traveller')])
  assert.deepEqual(race.map(({status})=>status),[201,201])
  const memberships=(await json('/api/rooms',200,get(traveller))).rooms
  assert.deepEqual(new Set(memberships.map(({id})=>id)),new Set([a.room.id,b.room.id,owned.room.id]))
  const peer=await create()
  await json('/api/invitations/join',201,post(peer,{token:token(a),displayName:'Peer'}))
  const room = () => json(root,200,get(owner))
  while ((await room()).participants.length<14) {
    const n=(await room()).participants.length
    await json(root+'/participants',201,post(owner,{displayName:'Free '+n}))
  }
  const profiles=await Promise.all([1,2].map((n)=>send(root+'/participants',post(owner,{displayName:'Last '+n}))))
  assert.deepEqual(profiles.map(({status})=>status).sort(),[201,409])
  const {id:unused}=await profiles.find((response)=>response.ok).json()
  const joined=await room()
  assert.equal(joined.participants.length,15)
  await expectError(root+'/participants',409,'roster_full',post(owner,{displayName:'Too many'}))
  const available=await json('/api/invitations/preview',200,post(await create(),{token:token(a)}))
  assert.equal(available.retainedProfileCount,15)
  const fresh=await create()
  const free=joined.participants.find((profile)=>!profile.claimed&&profile.id!==unused)
  const claim=await json('/api/invitations/join',200,post(fresh,{token:token(a),participantId:free.id,rosterVersion:joined.room.rosterVersion}))
  assert.equal(claim.participantId,free.id)
  await expectError('/api/invitations/join',409,'already_joined',
    post(fresh,{token:token(a),displayName:'Already joined'}))
  const member=(await json(root,200,get(fresh))).room
  await json(root+'/membership',200,post(fresh,{action:'leave',actorVersion:member.membershipVersion,rosterVersion:member.rosterVersion}))
  const returning=await json('/api/invitations/preview',200,post(fresh,{token:token(a),versioned:true}))
  const restored=await json('/api/invitations/restore',200,post(fresh,{token:token(a),
    membershipVersion:returning.returning.membershipVersion,rosterVersion:returning.rosterVersion}))
  assert.equal(restored.participantId,free.id)
  const details=await room()
  assert.equal(details.participants.length,15)
  await json(root+'/remove-profile',200,post(owner,{participantId:unused,
    actorVersion:details.room.membershipVersion,rosterVersion:details.room.rosterVersion}))
  await json(root+'/participants',201,post(owner,{displayName:'Replacement free profile'}))
  const finance=(await room()).room
  const headers={'X-Membership-Version':String(finance.membershipVersion),'X-Roster-Version':String(finance.rosterVersion)}
  const request = (method,data) => ({method,cookie:owner.cookie,headers,data})
  const expenses=root+'/expenses'
  const payload={description:'New expense',amount:12000,payerId:a.room.participantId,consumerIds:[free.id]}
  async function add() { return (await json(expenses,201,request('POST',payload))).expense }
  const addMany=async (count)=>{
    const results=[]
    for(let i=0;i<count;i+=5) results.push(...await Promise.all(Array.from({length:Math.min(count-i,5)},add)))
    return results
  }
  const retry = { ...request('POST',payload), headers:{ ...headers, 'Idempotency-Key':globalThis.crypto.randomUUID() } }
  const saved = await json(expenses,201,retry)
  const initial=[...await addMany(49), saved.expense]
  assert.deepEqual(await json(expenses,200,retry),saved)
  await expectError(expenses,409,'expense_limit_reached',request('POST',payload))
  let pending=initial[0]
  const checkpoints=[]
  const churn=10
  for(let i=0;i<=churn;i++) {
    if(i===0||i===churn) {
      const listed=await json(expenses,200,get(owner))
      assert.equal(listed.expenses.length,50)
      assert.ok(listed.expenses.every(({deletedAt})=>deletedAt===null))
      checkpoints.push({replacements:i,visible:listed.expenses.length,bytes:globalThis.Buffer.byteLength(JSON.stringify(listed))})
    }
    if(i===churn) break
    const path=expenses+'/'+pending.id
    const deleted=await json(path,200,request('DELETE',{expectedRevision:pending.revision}))
    assert.deepEqual(Object.keys(deleted.expense).sort(),['deletedAt','id','revision','roomId'])
    if(i===0) assert.deepEqual(await json(path,200,get(owner)),deleted)
    pending=await add()
  }
  const remaining=initial.slice(1).concat(pending)
  const removed=remaining.pop()
  await json(expenses+'/'+removed.id,200,request('DELETE',{expectedRevision:removed.revision}))
  assert.deepEqual(await json(expenses,200,retry),saved)
  await expectError(expenses,409,'beta_add_limit',request('POST',payload))
  const item=remaining[0]
  for (let i=1;i<=100;i++) {
    const {expense}=await json(expenses+'/'+item.id,200,request('PATCH',{
      ...payload, description:'Edit '+i, expectedRevision:item.revision,
    }))
    item.revision=expense.revision
  }
  await expectError(expenses+'/'+item.id,409,'beta_edit_limit',request('PATCH',{
    ...payload,description:'Over budget',expectedRevision:item.revision,
  }))
  assert.deepEqual((await json(expenses+'?include=active',200,get(owner))).expenseUsage,{additions:60,edits:100})
  const selection=remaining.map(({id,revision})=>({expenseId:id,expectedRevision:revision}))
  await json(root+'/settlements',201,request('POST',{selection,confirmed:true}))
  const sealed = (await json(expenses,200,retry)).expense
  assert.equal(sealed.id,saved.expense.id)
  assert.ok(sealed.settlementRoundId)
  assert.equal((await json(root+'/calculations',200,get(owner))).pairs.length,1)

  // Expiry is not contingent on manual closure or all balances being paid.
  const dueOwner=await create()
  const dueGuest=await create()
  const dueRoom=await open(dueOwner,'Overdue with an unpaid transfer')
  const duePath='/api/rooms/'+dueRoom.room.id
  const joinedDue=await json('/api/invitations/join',201,post(dueGuest,{token:token(dueRoom),displayName:'Debtor'}))
  const dueExpense=await json(duePath+'/expenses',201,post(dueOwner,{...payload,
    payerId:dueRoom.room.participantId,consumerIds:[joinedDue.participantId]}))
  await json(duePath+'/settlements',201,post(dueOwner,{confirmed:true,
    selection:[{expenseId:dueExpense.expense.id,expectedRevision:dueExpense.expense.revision}]}))
  assert.equal((await json(duePath+'/calculations',200,get(dueOwner))).pairs.length,1)
  assert.deepEqual(await json(duePath+'/delete',200,get(dueOwner)),{state:'available'})
  await fixture('capacity-expire-room',dueRoom.room.id)
  await expectError(duePath,404,'room_not_found',get(dueOwner))
  await expectError(duePath+'/delete',404,'room_not_found',post(dueOwner))
  assert.deepEqual(await json(duePath+'/delete',200,get(dueOwner)),{state:'pending'})
  await expectError(duePath+'/delete',404,'room_not_found',get(dueGuest))

  await fixture('capacity-expire-room',a.room.id)
  await expectError(root,404,'room_not_found',get(owner))
  await expectError(root+'/calculations',404,'room_not_found',get(owner))
  await expectError('/api/invitations/preview',404,'invitation_not_found',post(fresh,{token:token(a)}))
  await expectError('/api/rooms',429,'room_day_used',post(owner,{name:'Quota remains spent',displayName:'Owner'}))
  await expectResponse('/__fixture',204,{method:'POST',data:{action:'calculator-cooldown-expire',id:owner.guestId}})
  const newOwned=await open(owner,'Next owned with cleanup pending')
  await expectResponse('/api/rooms/'+b.room.id,200,get(traveller))
  await fixture('capacity-expire-room',owned.room.id)
  await fixture('capacity-claim-interrupted',a.room.id)
  const firstPass=await Promise.all([fixture('capacity-cleanup','',200),fixture('capacity-cleanup','',200)])
  assert.ok(firstPass.every(({steps})=>steps<=12))
  await fixture('capacity-reclaim',a.room.id)
  let resumed=0
  for(let i=0;i<5&&resumed===0;i++) {
    const work=await Promise.all([fixture('capacity-cleanup','',200),fixture('capacity-cleanup','',200)])
    resumed+=work.reduce((sum,{rooms})=>sum+rooms,0)
  }
  assert.equal(resumed,1)
  await expectResponse('/api/rooms/'+newOwned.room.id,200,get(owner))
  await expectResponse('/api/rooms/'+b.room.id,200,get(other))
  const state=await fixture('room-state','',200)
  assert.equal(state.rooms.some(({id})=>id===a.room.id),false)
  assert.equal(state.rooms.some(({id})=>id===dueRoom.room.id),false)
  assert.deepEqual(await json(duePath+'/delete',200,get(dueOwner)),{state:'gone'})
  console.log('Room capacity, churn, full single-round settlement and parallel cleanup passed:', JSON.stringify(checkpoints))
}

export async function testAdmission({ create, send, expectResponse }, limit) {
  const make = (guest, name) => send('/api/rooms', {
    method: 'POST', cookie: guest.cookie, data: { name, displayName: 'Owner' },
  })
  const counter = async () => (await expectResponse('/__fixture', 200, {
    method: 'POST', data: { action: 'capacity-admission' },
  })).json()
  const first = await create()
  const second = await create()
  const responses = await Promise.all([make(first, 'Admission 1'), make(second, 'Admission 2')])
  assert.deepEqual(responses.map(({ status }) => status).sort(), [201, 429])

  const { room } = await responses.find(response => response.ok).json()
  const nextMidnight = new Date(room.createdAt * 1000)
  nextMidnight.setUTCHours(24, 0, 0, 0)
  const availability = await expectResponse('/api/rooms/availability', 200)
  assert.equal(availability.headers.get('Set-Cookie'), null)
  const { available, resetAt } = await availability.json()
  assert.equal(available, false)
  assert.equal(resetAt, nextMidnight.getTime() / 1000)
  const winner = responses[0].ok ? first : second
  const loser = responses.find(response => !response.ok)
  for (const denial of [loser, await make(winner, 'Both limits exhausted')]) {
    assert.equal(denial.status, 429)
    assert.deepEqual(await denial.json(), { error: { code: 'room_creation_budget' } })
    assert.equal(denial.headers.get('Retry-After'), nextMidnight.toUTCString())
  }
  assert.equal((await counter()).at(-1).successful_creations, limit)

  await expectResponse('/api/rooms/' + room.id + '/delete', 200, { method: 'POST', cookie: winner.cookie })
  assert.equal((await counter()).at(-1).successful_creations, limit)
  await expectResponse('/__fixture', 204, { method: 'POST', data: { action: 'capacity-previous-day' } })
  assert.equal((await (await expectResponse('/api/rooms/availability', 200)).json()).available, true)
  assert.equal((await make(await create(), 'Next UTC day')).status, 201)
  assert.deepEqual((await counter()).slice(-2).map(({ successful_creations }) => successful_creations), [limit, 1])
  console.log('Daily admission: final-slot race, successful-only count, no deletion refund, reset and unauthenticated availability passed.')
}

export async function measureAttemptBudget({send,expectResponse}) {
  await expectResponse('/__fixture',204,{method:'POST',data:{action:'capacity-attempt-setup'}})
  const room=randomUUID()
  async function attempt(window, id = room) {
    const response=await send('/__test-capacity-attempt',{method:'POST',data:{room:id,window},headers:{'X-Test-Capacity':'1'}})
    return {status:response.status,...JSON.parse(response.headers.get('X-Test-Capacity'))}
  }
  const initial=await attempt(1)
  assert.equal(initial.status,200)
  const race=await Promise.all([attempt(1),attempt(1)])
  assert.deepEqual(race.map(({status})=>status).sort(),[200,429])
  const refused=await attempt(1)
  assert.equal(refused.status,429)
  const reset=await attempt(2)
  assert.equal(reset.status,200)
  const late=await attempt(1)
  assert.equal(late.status,429)
  const expiredId = randomUUID()
  assert.equal((await attempt(1,expiredId)).status,200)
  const sweep = await send('/__test-capacity-attempt-expiry',{method:'POST',data:{window:2},headers:{'X-Test-Capacity':'1'}})
  assert.equal(sweep.status,200)
  assert.deepEqual(await sweep.json(),{removed:1})
  assert.equal((await attempt(2)).status,200) // The current-window counter survived the sweep.
  const expiry = JSON.parse(sweep.headers.get('X-Test-Capacity'))
  return {initial,final:race.find(({status})=>status===200),refused,reset,late,expiry}
}

export async function replayUtcCohorts({create,expectResponse}) {
  const days = [{http:0,cron:0,reads:0,writes:0},{http:0,cron:0,reads:0,writes:0}]
  let day = days[0]
  async function request(path, status, guest, method = 'GET', data, cron = false) {
    const result = await expectResponse(path,status,{method,data,cookie:guest?.cookie,headers:{'X-Test-Capacity':'1'}})
    const meta = JSON.parse(result.headers.get('X-Test-Capacity'))
    day[cron?'cron':'http']++
    day.reads += meta.reads
    day.writes += meta.writes
    return result.json()
  }
  const seed = (action, room) => expectResponse('/__fixture',204,{method:'POST',data:{action,room}})
  const [a,b,c,d] = await Promise.all([create(),create(),create(),create()])
  const open = (actor,status=201) => request('/api/rooms',status,actor,'POST',{name:'UTC replay',displayName:'Owner'})
  const old = (await open(a)).room
  const overdue = (await open(b)).room
  const path = (room) => '/api/rooms/'+room.id
  async function useRoom(room,actor) {
    const expense = await request(path(room)+'/expenses',201,actor,'POST',{
      description:'UTC replay',amount:200,payerId:room.participantId,consumerIds:[room.participantId],
    })
    assert.equal((await request(path(room)+'/expenses/'+expense.expense.id,200,actor)).expense.revision,1)
  }
  await useRoom(overdue,b)
  await seed('capacity-previous-day')
  await seed('capacity-expire-room',overdue.id)
  day = days[1]
  const fresh = (await open(c)).room
  await open(d)
  assert.deepEqual((await open(b,429)).error,{code:'room_creation_budget'})
  await useRoom(old,a)
  await useRoom(fresh,c)
  let removed = 0
  for (let i=0;i<3 && removed===0;i++) {
    removed += (await request('/__test-capacity-cleanup',200,undefined,'POST',undefined,true)).rooms
  }
  assert.equal(removed,1)
  assert.equal((await request(path(overdue),404,b)).error.code,'room_not_found')
  await request(path(old),200,a)
  await request(path(fresh),200,c)
  assert.equal((await request('/api/rooms/availability',200)).available,false)
  for (const [room,actor] of [[old,a],[fresh,c]]) {
    const deletion = await request(path(room)+'/delete',200,actor,'POST')
    assert.equal(deletion.purgePending,false)
    assert.deepEqual(await request(path(room)+'/delete',200,actor),{state:'gone'})
  }
  return days
}

export async function measureRoomBudgets({send,expectResponse}, output, smallFixtures = false) {
  const raw = []
  const reuse = globalThis.process.argv.includes('--reuse')
  const enforce = !globalThis.process.argv.includes('--business-only')
  const probe=(action,room,value) => expectResponse('/__fixture',action.endsWith('status')?200:204,
    {method:'POST',data:{action,room,value}})
  const small = [
    {name:'small',family:'tight',occupied:12,members:3,creates:14,edits:3,profiles:4,rounds:1},
    {name:'typical',family:'tight',occupied:30,members:5,creates:35,edits:8,profiles:7,rounds:3},
  ]
  const boundary = [
    {name:'tight-single',family:'tight',occupied:100,members:14,creates:110,edits:40,profiles:18,rounds:1},
    {name:'tight-max',family:'tight',occupied:100,members:14,creates:110,edits:40,profiles:18,rounds:100},
    {name:'flex-multiple',family:'flex',occupied:100,members:14,creates:130,edits:80,profiles:25,rounds:10},
    {name:'flex-max',family:'flex',occupied:100,members:14,creates:130,edits:80,profiles:25,rounds:100},
  ]
  const selectedSizes = globalThis.process.argv.includes('--selection-sizes')
    ? [1, 10, 25, 50, 100].map((occupied) => ({
      name: 'selection-' + occupied, family: 'tight', occupied, members: 14, creates: occupied, edits: 0, profiles: 14, rounds: 1,
    }))
    : undefined
  const fixtures = globalThis.process.argv.includes('--all-fixtures')
    ? [...small, ...boundary, ...(selectedSizes ?? [])]
    : selectedSizes ?? (smallFixtures ? small : boundary)
  if (globalThis.process.argv.includes('--without-reference-index')) await probe('capacity-without-reference-index','')
  for (const config of fixtures) {
    let phase='active'
    // Keep synthetic application time behind SQL wall time, including after six 60s revisits.
    const cadence = globalThis.process.argv.find(arg => arg.startsWith('--cadence='))?.slice(10) ?? 'burst'
    assert.ok(['burst','paused','split'].includes(cadence))
    const startSecond = Math.floor(Date.now() / 1000) - 3600
    let seconds = startSecond
    const coordinated = globalThis.process.argv.includes('--coordinated')
    const pairedRefresh = globalThis.process.argv.includes('--paired-refresh')
    // Pair the fixture's normal session POST with the room action path for each actor.
    let sessionCount = 0
    const actors=[]
    async function guest() {
      const label = sessionCount++ === 0 ? 'owner' : phase === 'abandoned' ? 'discarded-owner' : 'member-'+(sessionCount-1)
      const response=await call('onboarding','/api/session','POST',null,undefined,[201],{},true)
      raw.at(-1).actor = label
      return {label,cookie:response.response.headers.get('Set-Cookie').split(';')[0],guestId:response.parsed.guestId}
    }
    async function call(action,path,method,actor,data,statuses=[200],headers={},capture=false) {
      if (phase !== 'diagnostic' && cadence !== 'burst') {
        // User intents advance independently. Immediate follow-up reads share the action second in paused mode.
        if (action === 'calculationRefresh') seconds += 60
        else if (actor || action === 'onboarding') {
          if (cadence === 'split' || !['postWriteSync','profileRead','postRenameRoom','postWriteExpenses','postWriteRoom'].includes(action)) seconds++
        }
      }
      const response=await send(path,{method,cookie:actor?.cookie,data,headers:{'X-Test-Capacity':'1','X-Test-Session-Clock':String(seconds),...headers}})
      const body=await response.text()
      assert.ok(statuses.includes(response.status),action+' HTTP '+response.status+' '+body)
      const metrics=JSON.parse(response.headers.get('X-Test-Capacity'))
      raw.push({gzipBytes:gzipSync(body).length,variant:config.name,phase,action,actor:actor?.label ?? 'fixture',cadence,second:seconds-startSecond,status:response.status,bytes:globalThis.Buffer.byteLength(body),...metrics})
      const parsed=body?JSON.parse(body):null
      return capture?{response,parsed}:parsed
    }
    await call('beforeRoom','/api/rooms/availability','GET',null)
    const owner=await guest()
    const room=await call('roomCreate','/api/rooms','POST',owner,{name:'Budget '+config.name,displayName:'Owner'},[201])
    const roomId=room.room.id, token=new URL(room.invitationUrl).hash.slice(1)
    const root='/api/rooms/'+roomId
    const list=root+'/expenses'
    const pairedPath = list + (coordinated ? '?include=active' : '?include=room')
    const historyPath = (known, cached = false) => {
      if (!coordinated) return root+'/settlements'
      if (!reuse) return pairedPath+'&knownFinalized='+known
      return pairedPath+(cached ? '&knownFinalized='+known : '')+'&pairedHistory=1'
    }
    if (enforce) await call('counterInit','/__test-capacity-budget-init','POST',null,{room:roomId,family:config.family})
    for(let i=0;i<config.profiles-config.members;i++) {
      const profile=await call('profileAdd',root+'/participants','POST',owner,{displayName:'Free '+i},[201])
      const {room:now}=await call('profileRead',root,'GET',owner)
      await call('profileRename',root+'/rename-profile','POST',owner,{participantId:profile.id,
        actorVersion:now.membershipVersion,rosterVersion:now.rosterVersion,displayName:'Renamed '+i})
      const {room:after}=await call('profileRead',root,'GET',owner)
      await call('profileDelete',root+'/remove-profile','POST',owner,{participantId:profile.id,
        actorVersion:after.membershipVersion,rosterVersion:after.rosterVersion})
    }
    for(let i=0;i<config.members;i++) {
      const actor=await guest()
      await call('invitePreview','/api/invitations/preview','POST',actor,{token,versioned:true})
      const member=await call('inviteJoin','/api/invitations/join','POST',actor,{token,displayName:'Guest '+i},[201])
      actors.push({...actor,id:member.participantId})
    }
    await call('roomSession','/api/session','GET',owner)
    await call('roomList','/api/rooms','GET',owner)
    await call('allowance','/api/rooms/allowance','GET',owner)
    if (!coordinated) await call('openingExpenses',list,'GET',owner)
    if (!pairedRefresh) await call('openingRounds',root+'/settlements','GET',owner)
    const {room:version}=coordinated ? (await call('openingSync',pairedPath,'GET',owner)).details : await call('roster',root,'GET',owner)
    await call('roomRename',root+'/rename','POST',owner,{
      name:'Renamed budget '+config.name,actorVersion:version.membershipVersion,nameRevision:version.nameRevision,
    })
    await call('postRenameRoom',coordinated ? pairedPath : root,'GET',owner)
    const intent={'X-Membership-Version':String(version.membershipVersion),'X-Roster-Version':String(version.rosterVersion)}
    const base={description:'Shared expense',amount:1400,payerId:room.room.participantId,consumerIds:actors.map(({id})=>id)}
    const writeIntent = reuse ? {...intent,'X-SplitParty-Overview':'1'} : intent
    async function expenseWrite(action, path, method, data, status) {
      const result = await call(action,path,method,owner,data,[status],writeIntent)
      if (reuse) assert.ok(result.overview?.expenses && result.overview.details.room.id===roomId)
      return result.expense
    }
    const add=()=>expenseWrite('create',list,'POST',base,201)
    let revisionSum = 0, sealed = 0
    async function refresh() {
      const mutation = raw.at(-1).action
      if (mutation !== 'finalize') revisionSum++

      if (reuse && mutation !== 'finalize') {
        if (cadence === 'split') seconds++ // Hold the next user action at the matched baseline second.
        return
      }
      if (pairedRefresh) {
        const snapshot = await call('postWriteSync',pairedPath,'GET',owner)
        if (globalThis.process.argv.includes('--probe-freshness')) {
          const previous = phase
          phase = 'diagnostic'
          const stamp = await call('freshness','/__test-capacity-freshness?room='+roomId,'GET',owner)
          assert.equal(stamp.revisions,revisionSum)
          assert.equal(stamp.finalized,sealed)
          assert.equal(stamp.finalized,snapshot.finalizedCount)
          assert.deepEqual(stamp.details,snapshot.details)
          phase = previous
        }
      }
      else {
        await call('postWriteExpenses',list,'GET',owner)
        await call('postWriteRoom',root,'GET',owner)
      }
    }
    const current=[]
    for(let i=0;i<config.occupied;i++) { current.push(await add()); await refresh() }
    for(let i=0;i<config.creates-config.occupied;i++) {
      const before=current[0]
      await expenseWrite('delete',list+'/'+before.id,'DELETE',{expectedRevision:before.revision},200)
      await refresh()
      current[0]=await add()
      await refresh()
    }
    for(let i=0;i<config.edits;i++) {
      const restoreFullRoster = i === config.edits - 1 || i % 2 === 1
      const fields = restoreFullRoster ? base : {
        ...base,
        payerId: actors[0].id,
        consumerIds: [room.room.participantId],
      }
      current[0]=await expenseWrite('edit',list+'/'+current[0].id,'PATCH',
        {...fields,description:'Edited '+i,expectedRevision:current[0].revision},200)
      await refresh()
    }
    // A stale UPDATE and its diagnostic read observe the same D1 transaction.
    if (config.edits > 0) {
      phase='diagnostic'
      await call('staleEdit',list+'/'+current[0].id,'PATCH',owner,
        {...base,expectedRevision:current[0].revision-1},[409],intent)
      assert.equal(raw.at(-1).diagnostics[0].returned,1)
      const successful = raw.filter(row => row.variant === config.name && ['edit','delete'].includes(row.action))
      for (const row of successful) {
        assert.equal(row.diagnostics[0].returned,coordinated ? 0 : 1)
        if (coordinated) assert.equal(row.diagnostics[0].reads,0)
      }
      phase='active'
    }
    if (boundary.includes(config)) {
      const record=current[0]
      if (enforce) await call('editBudgetRefused',list+'/'+record.id,'PATCH',owner,
        {...base,description:'Beyond candidate quota',expectedRevision:record.revision},[500],intent)
      if (!enforce && cadence !== 'burst') seconds++ // Align the clock of the omitted proposal-only refusal.
      assert.equal((await call('readFirst',list+'/'+record.id,'GET',owner)).expense.revision,record.revision)
    }

    phase='completion'
    for(let i=0;i<config.rounds;i++) {
      const start=Math.floor(i*current.length/config.rounds)
      const end=Math.floor((i+1)*current.length/config.rounds)
      const items=current.slice(start,end)
      const selection=items.map(({id,revision})=>({expenseId:id,expectedRevision:revision}))
      if (i === 0) {
        phase='diagnostic'
        // Each read is first after a 60s idle interval, then repeated in the same application second.
        for (const [label,path,method,data] of [
          ['Room',root,'GET'], ['Expenses',list,'GET'], ['Sync',pairedPath,'GET'],
          ['History',historyPath(0),'GET'], ['Calculation',root+'/calculations','GET'],
          ['Preview',root+'/settlements/preview','POST',{selection}],
        ]) {
          seconds += 60
          for (const timing of ['Elapsed','Burst']) {
            await call('timed'+label+timing,path,method,owner,data,[200],intent)
            const sample = raw.at(-1)
            assert.equal(sample.session.changes, timing === 'Elapsed' ? 1 : 0)
            assert.equal(sample.session.writes, timing === 'Elapsed' ? 1 : 0)
          }
        }
        phase='completion'
      }
      await call('preview',root+'/settlements/preview','POST',owner,{selection},[200],intent)
      sealed += items.length
      await call('finalize',root+'/settlements','POST',owner,{selection,confirmed:true},[201],intent)
      await refresh()
      if (!pairedRefresh) await call('postFinalizeRounds',root+'/settlements','GET',owner)
    }
    if (pairedRefresh) await call('historyOpen',historyPath(0),'GET',owner)
    if (globalThis.process.argv.includes('--history-visit')) {
      if (reuse) { if (cadence !== 'burst') seconds++ }
      else if (coordinated) await call('wakeSync',pairedPath,'GET',owner)
      else {
        await call('wakeRoom',root,'GET',owner)
        await call('wakeExpenses',list,'GET',owner)
      }
      await call('wakeRounds',historyPath(config.occupied,true),'GET',owner)
    }
    if (pairedRefresh) await call('historyReopen',historyPath(config.occupied,true),'GET',owner)
    const allowance = await call('allowance', '/api/rooms/allowance', 'GET', owner)
    assert.equal(allowance.remaining, 0)
    const counters=enforce ? await (await probe('capacity-budget-status',roomId)).json() : []
    if (enforce) {
      const spent = (family)=>counters.find((row)=>row.family===family).spent
      assert.equal(spent('edit') ?? 0,config.edits)
      assert.equal(spent('create'),config.creates)
      assert.equal(spent('profile'),config.profiles)
    }
    const former = actors[1]
    const { room: member } = await call('departingMember',root,'GET',former)
    await call('leave',root+'/membership','POST',former,{action:'leave',
      actorVersion:member.membershipVersion,rosterVersion:member.rosterVersion})
    const visits = {}
    for (const [role, actor] of [['organizer',owner], ['active',actors[0]], ['former',former]]) {
      phase='calculation:'+role
      if (role === 'former') await call('formerRooms','/api/rooms/former','GET',actor)
      const view=await call('calculationOpen',root+'/calculations','GET',actor)
      const token=reuse ? '?knownCalculation='+[view.participantId,view.revision,view.rosterVersion].join('.') : ''
      const again=await call('calculationRefresh',root+'/calculations'+token,'GET',actor)
      if (reuse) {
        assert.equal(again.pairs,null)
        assert.equal(again.hasFinalized,null)
        assert.deepEqual({...again,pairs:view.pairs,hasFinalized:view.hasFinalized},view)
      } else assert.deepEqual(again,view)
      assert.ok(view.hasFinalized && view.pairs.length>0)
      visits[role]={pairs:view.pairs.length,contributions:view.pairs.reduce((n,pair)=>n+pair.contributions.length,0)}
    }
    phase='active'
    await call('afterRoom','/api/rooms/availability','GET',null)
    phase='diagnostic'
    for(const extend of [false,true]) {
      for(const old of [true,false]) {
        const result=await call(
          (old?'oldSession':'newSession')+(extend?'Extend':'Noop'),
          '/__test-capacity-session','POST',null,{old,extend},
        )
        assert.deepEqual(result,{resolved:true,idleSeconds:extend?100:99})
      }
    }
    phase='purge'
    const removal=await call('manualDelete',root+'/delete','POST',owner,undefined,[200,202])
    let removed = removal.purgePending ? 0 : 1
    if (!removed) {
      assert.equal((await call('pendingDeletionStatus',root+'/delete','GET',owner)).state,'pending')
    }
    assert.equal((await call('deletedAllowance','/api/rooms/allowance','GET',owner)).remaining,0)
    for(let i=0;i<20&&removed===0;i++) {
      const done=await call('purge','/__test-capacity-cleanup','POST',null)
      removed+=done.rooms
    }
    assert.equal(removed,1)
    assert.equal((await call('completedDeletionStatus',root+'/delete','GET',owner)).state,'gone')
    if (enforce) await call('counterRemove','/__test-capacity-budget-remove','POST',null,{room:roomId})
    phase='diagnostic'
    const empty=await call('emptyPurge','/__test-capacity-cleanup','POST',null)
    assert.equal(empty.steps,0)
    await expectResponse('/__fixture',204,{method:'POST',data:{
      action:'capacity-retention-expire',id:owner.guestId,guests:actors.map(({guestId})=>guestId),
    }})
    const retention=await call('retainedCounterExpiry','/__test-capacity-cleanup','POST',null)
    assert.deepEqual(retention,{steps:0,rooms:0,children:0,oldCounters:config.members+1})
    assert.equal((await call('restoredAllowance','/api/rooms/allowance','GET',owner)).remaining,1)
    phase='abandoned'
    const churnActor=await guest()
    for(let i=0;i<5;i++) {
      const unused=await call('abandonedCreate','/api/rooms','POST',churnActor,{name:'Discarded '+i,displayName:'Owner'},[201])
      const discard='/api/rooms/'+unused.room.id
      await call('abandonedOpen',discard,'GET',churnActor)
      await call('abandonedAllowance','/api/rooms/allowance','GET',churnActor)
      assert.deepEqual(await call('abandonedDelete',discard+'/delete','POST',churnActor),{purgePending:false})
    }
    assert.equal((await call('abandonedAllowance','/api/rooms/allowance','GET',churnActor)).remaining,1)
    const hash = createHash('sha256').update(churnActor.cookie.split('=')[1]).digest('hex')
    await expectResponse('/__fixture',204,{method:'POST',data:{action:'expire-idle',hash}})
    // Even though the request clock is behind, the SQL wall clock has reached expiry.
    phase = 'diagnostic'
    await call('expiredAtDatabaseTime','/api/session','GET',churnActor,undefined,[401])
    output({config,counters,visits,raw:raw.filter((row)=>row.variant===config.name)})
  }
}


export async function measureReferenceVisibility({send,expectResponse},withoutIndex) {
  if (withoutIndex) await expectResponse('/__fixture',204,{method:'POST',data:{action:'capacity-without-reference-index'}})
  const session = await expectResponse('/api/session',201,{method:'POST'})
  const cookie = session.headers.get('set-cookie').split(';')[0]
  const post = data => ({method:'POST',cookie,data})
  const {room} = await (await expectResponse('/api/rooms',201,post({name:'Sparse references',displayName:'Owner'}))).json()
  const root = '/api/rooms/'+room.id
  for (let i=0; i<14; i++) await expectResponse(root+'/participants',201,post({displayName:'Unclaimed '+i}))
  for (let i=0; i<100; i++) await expectResponse(root+'/expenses',201,post({
    description:'Owner only',amount:100,payerId:room.participantId,consumerIds:[room.participantId],
  }))
  const include = globalThis.process.argv.includes('--baseline') ? 'room' : 'active'
  const headers = {'X-Test-Capacity':'1','X-Test-Session-Clock':String(Math.floor(Date.now()/1000))}
  const response = await send(root+'/expenses?include='+include,{cookie,headers})
  assert.equal(response.status,200)
  const {details,expenses} = await response.json()
  assert.equal(details.participants.filter(p=>p.canRemove).length,14)
  assert.equal(expenses.length,100)
  const visibility = JSON.parse(response.headers.get('X-Test-Capacity'))
  if (!globalThis.process.argv.includes('--edit-probes')) return visibility
  let item = expenses[0]
  const operations = {}
  for (const [name,method,overrides] of [
    ['description','PATCH',{description:'Description changed'}],['amount','PATCH',{amount:101}],
    ['payer','PATCH',{payerId:details.participants.find(person=>!person.claimed).id}],
    ['delete','DELETE',{}],
  ]) {
    const data = method === 'DELETE' ? {expectedRevision:item.revision}
      : {description:item.description,amount:item.amount,payerId:item.payerId,consumerIds:item.consumerIds,expectedRevision:item.revision,...overrides}
    const saved = await send(root+'/expenses/'+item.id,{cookie,method,data,headers})
    assert.equal(saved.status,200)
    item = (await saved.json()).expense
    operations[name] = JSON.parse(saved.headers.get('X-Test-Capacity'))
  }
  return {visibility,operations}
}
