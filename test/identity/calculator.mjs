import assert from 'node:assert/strict'
import console from 'node:console'
import { URL } from 'node:url'

export async function testCalculator({create,expectResponse,expectError,send}) {
  const options=(guest,method='GET',data,headers)=>({cookie:guest?.cookie,method,data,headers})
  const json=async (path,status,...args)=>(await expectResponse(path,status,options(...args))).json()
  const post=(path,status,guest,data,headers)=>json(path,status,guest,'POST',data,headers)
  const createRoom=(owner)=>post('/api/rooms',201,owner,{name:'Calculator',displayName:'Owner'})
  const base=(item)=>'/api/rooms/'+item.room.id
  const allowance=(owner)=>json('/api/rooms/allowance',200,owner)
  const remove=(path,status,owner)=>post(path+'/delete',status,owner)
  const setup=(action,input={})=>expectResponse('/__fixture',204,options(undefined,'POST',{action,...input}))
  const fixture=(action,room)=>post('/__fixture',200,undefined,{action,room})
  const installExpense=(path,owner,payerId,consumerIds)=>post(path+'/expenses',201,owner,{
    description:'Shared purchase',amount:101,payerId,consumerIds,
  }).then(({expense})=>expense)
  const selection=(expense)=>[{expenseId:expense.id,expectedRevision:expense.revision}]
  const join=(room,guest,name)=>post('/api/invitations/join',201,guest,{
    token:new URL(room.invitationUrl).hash.slice(1),displayName:name,
  })
  const [owner,member,outsider]=await Promise.all([create(),create(),create()])
  const unusedOwner=await create()
  const unused=await createRoom(unusedOwner)
  assert.equal((await allowance(unusedOwner)).resetAt,unused.room.createdAt+86400)
  assert.deepEqual(await remove(base(unused),200,unusedOwner),{purgePending:false})
  assert.equal((await allowance(unusedOwner)).remaining,0)
  const draftOwner=await create()
  const draftRoom=await createRoom(draftOwner)
  const draftPath=base(draftRoom)
  await setup('fault',{fault:'expense-reference'})
  try { await post(draftPath+'/expenses',500,draftOwner,{description:'Rollback',amount:101,
    payerId:draftRoom.room.participantId,consumerIds:[draftRoom.room.participantId]}) }
  finally { await setup('clear') }
  assert.equal((await allowance(draftOwner)).remaining,0)
  const draft=await installExpense(draftPath,draftOwner,draftRoom.room.participantId,[draftRoom.room.participantId])
  await post(draftPath+'/settlements/preview',200,draftOwner,{selection:selection(draft)})
  assert.equal((await allowance(draftOwner)).remaining,0)
  await json(draftPath+'/expenses/'+draft.id,200,draftOwner,'DELETE',{expectedRevision:draft.revision})
  assert.equal((await allowance(draftOwner)).remaining,0)
  assert.deepEqual(await remove(draftPath,200,draftOwner),{purgePending:false})
  await expectError('/api/rooms',429,'room_day_used',options(draftOwner,'POST',{name:'Too soon',displayName:'Owner'}))
  assert.ok(Object.values(await fixture('calculator-graph',draftRoom.room.id)).every((n)=>n===0))

  const room=await createRoom(owner)
  const path=base(room)
  const syncPath = path + '/expenses?include=room'
  assert.deepEqual(await json(syncPath, 200, owner), {
    details: await json(path, 200, owner), expenses: [],
  })
  await expectError(syncPath, 404, 'room_not_found', options(outsider))
  await post(path+'/rename',200,owner,{name:'Calculator',actorVersion:0,nameRevision:0})
  assert.equal((await allowance(owner)).remaining,0)
  assert.equal((await allowance(owner)).resetAt,room.room.createdAt+86400)
  const emptyHistory = path+'/expenses?include=active&pairedHistory=1'
  const empty = await json(emptyHistory,200,owner)
  assert.deepEqual([empty.rounds, empty.finalized], [[], []])
  const warmEmpty = await json(emptyHistory+'&knownFinalized=0',200,owner)
  assert.deepEqual([warmEmpty.rounds, warmEmpty.finalized], [null, null])
  const guest=await join(room,member,'Guest')
  assert.equal((await allowance(owner)).remaining,0)
  assert.equal((await allowance(member)).remaining,1)
  await expectError(path+'/delete',403,'organizer_required',options(member,'POST'))
  const activePersonal = path + '/expenses?include=active&personal=1'
  const firstPersonal = await json(activePersonal,200,member)
  const hint = ({participantId,revision,rosterVersion}) => [participantId,revision,rosterVersion].join('.')
  assert.deepEqual(firstPersonal.personal,await json(path+'/calculations',200,member))
  assert.equal(firstPersonal.personal.participantId,guest.participantId)
  assert.equal(firstPersonal.personal.pendingInvolvement,false)
  const cachedPersonal = activePersonal+'&knownCalculation='+hint(firstPersonal.personal)
  const unchanged = await json(cachedPersonal+'&since='+firstPersonal.syncRevision,200,member)
  assert.equal(unchanged.change,null)
  assert.deepEqual(unchanged.personal,{...firstPersonal.personal,hasFinalized:null,pairs:null})
  const purchase=await installExpense(path,owner,room.room.participantId,[guest.participantId])
  const pendingChange = await json(cachedPersonal+'&since='+firstPersonal.syncRevision,200,member)
  assert.equal(pendingChange.change.id,purchase.id)
  assert.equal(pendingChange.personal.pendingInvolvement,true)
  assert.equal(pendingChange.personal.pairs,null)
  assert.deepEqual((await json(path+'/calculations',200,member)).pairs,[])
  await expectError(activePersonal,404,'room_not_found',options(outsider))
  await expectError(activePersonal,401,'session_required',options())
  const roundData={selection:selection(purchase),confirmed:true}
  await expectError(path+'/settlements',403,'settlement_organizer_required',options(member,'POST',roundData))
  await setup('fault',{fault:'calculation-version'})
  try { await post(path+'/settlements',500,owner,roundData) }
  finally { await setup('clear') }
  assert.equal((await allowance(owner)).remaining,0)
  assert.deepEqual((await json(path+'/settlements',200,owner)).rounds,[])
  const [competed, concurrentRead] = await Promise.all([
    Promise.all([owner,owner].map(actor=>
      send(path+'/settlements',options(actor,'POST',roundData,{'X-Test-Wave':'first-calculation'})))),
    json(activePersonal+'&pairedHistory=1',200,member),
  ])
  // Whichever transaction wins, room history and this viewer's money agree.
  assert.equal(concurrentRead.personal.hasFinalized,concurrentRead.finalizedCount===1)
  assert.equal(concurrentRead.personal.pendingInvolvement,concurrentRead.expenses.length===1)
  assert.equal(concurrentRead.personal.pairs[0]?.outgoing ?? 0,concurrentRead.finalizedCount*101)
  assert.deepEqual(competed.map(({status})=>status).sort(),[201,409])
  assert.equal((await allowance(owner)).remaining,0)
  assert.equal((await allowance(member)).remaining,1)
  const synced = await json(syncPath, 200, owner)
  assert.deepEqual(synced.details, await json(path, 200, owner))
  assert.deepEqual(synced.expenses, (await json(path + '/expenses', 200, owner)).expenses)
  assert.ok(synced.expenses[0].settlementRoundId, 'The combined read sees a finalized expense')
  await expectError(path+'/calculations',404,'room_not_found',options(outsider))
  const result=await json(path+'/calculations',200,member)
  const afterFinal = await json(cachedPersonal+'&since='+pendingChange.syncRevision,200,member)
  assert.equal(afterFinal.finalizedCount,1)
  assert.deepEqual(afterFinal.personal,result)
  const differentViewer = await json(activePersonal+'&knownCalculation='+hint(result),200,owner)
  assert.equal(differentViewer.personal.participantId,room.room.participantId)
  assert.equal(differentViewer.personal.pairs[0].incoming,101)
  assert.equal(differentViewer.personal.pairs[0].outgoing,0)
  await expectError(activePersonal,409,'identity_changed',options(member,'GET',undefined,{'X-Expected-Guest-Id':owner.guestId}))
  assert.equal(result.revision,1)
  assert.equal(result.pairs[0].outgoing,101)
  assert.equal(result.pairs[0].incoming,0)
  assert.deepEqual(result.pairs[0].contributions.map(item => item.id),[purchase.id])
  assert.deepEqual(Object.keys(result.pairs[0]).sort(),['contributions','incoming','outgoing','peer'])
  await expectError(path+'/payments',410,'financial_feature_retired',options(owner,'POST',{}))
  await expectError(path+'/payment-history',410,'financial_feature_retired',options(owner))
  await expectError(path+'/calculations',409,'financial_client_update_required',options(owner,'GET',undefined,{'X-SplitParty-Finance':'expense-allocation-v2'}))

  await expectError(path+'/expenses',409,'beta_finalized',options(owner,'POST',{
    description:'After final',amount:101,payerId:room.room.participantId,consumerIds:[room.room.participantId],
  }))
  assert.equal((await json(path+'/calculations',200,member)).revision,1)
  const activePath = path+'/expenses?include=active'
  const history = await json(activePath+'&knownFinalized=0',200,owner)
  const full = (await json(syncPath,200,owner)).expenses
  assert.deepEqual(history.expenses,full.filter(item => item.settlementRoundId === null))
  assert.deepEqual(history.finalized,full.filter(item => item.settlementRoundId !== null))
  assert.equal(history.finalizedCount,history.finalized.length)
  assert.deepEqual(history.rounds,(await json(path+'/settlements',200,owner)).rounds)
  const legacyWarm = await json(activePath+'&knownFinalized='+history.finalizedCount,200,owner)
  assert.deepEqual(legacyWarm.rounds,history.rounds)
  assert.equal(legacyWarm.finalized,null)
  const changed = await json(activePath+'&knownFinalized=0&pairedHistory=1',200,owner)
  assert.deepEqual([changed.rounds, changed.finalized], [history.rounds, history.finalized])
  const warm = await json(activePath+'&knownFinalized=1&pairedHistory=1',200,owner)
  assert.deepEqual([warm.rounds, warm.finalized], [null, null])
  assert.equal(warm.personal,undefined)
  assert.deepEqual(warm.expenses, history.expenses)
  assert.equal((await json(activePath,200,owner)).finalized,undefined)
  const memberRoom=(await json(path,200,member)).room
  await post(path+'/membership',200,member,{action:'leave',actorVersion:memberRoom.membershipVersion,rosterVersion:memberRoom.rosterVersion})
  assert.deepEqual((await json(path+'/calculations',200,member)).pairs,result.pairs)
  for (const suffix of ['/expenses', '/expenses?include=active', '/expenses?include=active&personal=1', '/expenses?include=active&since=0&personal=1', '/expenses?include=active&knownFinalized=0', '/expenses?include=active&knownFinalized=1&pairedHistory=1', '/expenses?include=room', '/settlements', '/settlements/pending']) {
    await expectError(path + suffix, 404, 'room_not_found', options(member))
    await expectError(path + suffix, 404, 'room_not_found',
      options(member, 'GET', undefined, { 'X-SplitParty-Finance': 'expense-allocation-v2' }))
  }
  await remove(path,200,owner)
  await expectError(path+'/calculations',404,'room_not_found',options(member))
  assert.deepEqual(await json(path+'/delete',200,owner),{state:'gone'})
  assert.ok(Object.values(await fixture('calculator-graph',room.room.id)).every((n)=>n===0))
  const refused=await expectResponse('/api/rooms',429,options(owner,'POST',{name:'Too soon',displayName:'Owner'}))
  assert.deepEqual(await refused.json(),{error:{code:'room_day_used'}})
  assert.ok(Date.parse(refused.headers.get('Retry-After'))>Date.now())
  const other=await createRoom(outsider)
  await join(other,member,'Guest')
  await setup('calculator-cooldown-expire',{id:owner.guestId})
  const backlog=await createRoom(owner)
  const backlogPath=base(backlog)
  const profiles=[backlog.room.participantId]
  for(let n=0;n<14;n++) profiles.push((await post(backlogPath+'/participants',201,owner,{displayName:'Free '+n})).id)
  for(let n=0;n<50;n++) await installExpense(backlogPath,owner,backlog.room.participantId,profiles)
  await expectError(backlogPath+'/delete',404,'room_not_found',options(member,'POST'))
  assert.deepEqual(await remove(backlogPath,202,owner),{purgePending:true})
  assert.deepEqual(await json(backlogPath+'/delete',200,owner),{state:'pending'})
  await expectError(backlogPath,404,'room_not_found',options(owner))
  for(let n=0;n<3;n++) await fixture('capacity-cleanup','')
  assert.deepEqual(await json(backlogPath+'/delete',200,owner),{state:'gone'})
  assert.ok(Object.values(await fixture('calculator-graph',backlog.room.id)).every((n)=>n===0))
  assert.equal((await allowance(owner)).remaining,0)
  assert.equal((await json(base(other),200,outsider)).room.id,other.room.id)

  const [holdHost, kicked, stillActive, nextHost]=await Promise.all([create(),create(),create(),create()])
  const old=await createRoom(holdHost)
  const [kickedMember]=await Promise.all([join(old,kicked,'Kicked'),join(old,stillActive,'Active')])
  const oldPath=base(old)
  const detail=await json(oldPath,200,holdHost)
  await post(oldPath+'/membership',200,holdHost,{action:'kick',subjectId:kickedMember.participantId,
    subjectVersion:0,actorVersion:detail.room.membershipVersion,rosterVersion:detail.room.rosterVersion})
  await remove(oldPath,200,holdHost)
  const newRoom=await createRoom(nextHost)
  await join(newRoom,kicked,'Previously kicked')
  await join(newRoom,stillActive,'Previously active')

  const raceOwner=await create()
  const racing=await createRoom(raceOwner)
  const racePath=base(racing)
  const concurrent=await Promise.all([
    send(racePath+'/rename',options(raceOwner,'POST',{name:'Renamed',actorVersion:0,nameRevision:0})),
    send(racePath+'/participants',options(raceOwner,'POST',{displayName:'Pending'})),
  ])
  assert.deepEqual(concurrent.map(({status})=>status).sort(),[200,201])
  assert.equal((await allowance(raceOwner)).remaining,0)
  assert.equal((await json(racePath,200,raceOwner)).room.name,'Renamed')
  console.log('Calculator D1 passed: rolling creation quota, transactional rollback, scoped reads, retired writes, UTC reset, multi-room admission, pending and complete purge.')
}
