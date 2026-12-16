import assert from 'node:assert/strict'
import { expenseCreateProtocol, financialProtocolHeader } from '../../domain/financial-protocol.ts'

export async function checkFinalRoomAccess(db, call, actor) {
  const create = async label => {
    const owner = await actor()
    const {body:{room,invitationUrl}} = await call('create '+label,'/api/rooms',{
      actor:owner,method:'POST',status:201,data:{name:label,displayName:'Owner'}})
    return {owner,room,path:'/api/rooms/'+room.id,token:invitationUrl.split('#')[1]}
  }
  const post = async (action,path,guest,data,status=200,headers) =>
    (await call(action,path,{actor:guest,method:'POST',data,status,headers})).body
  const read = async (room,guest) => (await call('read roster',room.path,{actor:guest})).body
  const reserve = (room,name,status=201) => post('add free profile',room.path+'/participants',room.owner,{displayName:name},status)
  const join = (room,guest,data,status) => post('invitation join','/api/invitations/join',guest,{token:room.token,...data},status)
  const preview = (room,guest,status=200) => post('invitation preview','/api/invitations/preview',guest,{token:room.token,versioned:true},status)
  const criteria = meta => ({'X-Membership-Version':String(meta.membershipVersion),'X-Roster-Version':String(meta.rosterVersion)})
  const expenseHeaders = (owner, versions) => ({
    ...versions, [financialProtocolHeader]:expenseCreateProtocol,
    'X-Expected-Guest-Id':owner.guestId, 'Idempotency-Key':globalThis.crypto.randomUUID(),
  })
  const empty = await create('Empty')
  await post('direct empty delete',empty.path+'/delete',empty.owner,undefined,[200,202])
  const room = await create('Final')
  const other = await create('Other room')
  const otherFree = await reserve(other,'Other profile')
  const peer = await actor(), guest = await actor()
  const linked = await join(room,peer,{displayName:'Existing'},201)
  const reserved = await reserve(room,'Макс')
  const stale = await preview(room,guest)
  const issue = async (subject, sender=room.owner, status=201, target=room) => {
    const body = await post('issue profile invite',target.path+'/profile-invitation',sender,{participantId:subject.id},status)
    return body.invitationUrl?.split('#profile-')[1] ?? body
  }
  const redeem = (token,receiver,status=200) => post('redeem profile invite','/api/invitations/join',receiver,{profileToken:token},status)
  const inspect = (token,receiver,status=200) => post('preview profile invite','/api/invitations/preview',receiver,{profileToken:token},status)
  assert.equal((await issue(reserved,room.owner,409)).error.code,'profile_invite_unavailable')
  const roster = await read(room,room.owner)
  const command = async action => {
    const current=await read(room,room.owner)
    const subject=current.participants.find(p=>p.id===linked.participantId)
    return post(action,room.path+'/membership',room.owner,{action,actorVersion:current.room.membershipVersion,
      rosterVersion:current.room.rosterVersion,subjectVersion:subject.membershipVersion,subjectId:subject.id})
  }
  await command('kick')
  const headers=criteria((await read(room,room.owner)).room)
  const {expense} = await post('add expense',room.path+'/expenses',room.owner,
    {description:'Meal',amount:10000,payerId:room.room.participantId,consumerIds:[reserved.id,room.room.participantId]},201,expenseHeaders(room.owner,headers))
  const finish={selection:[{expenseId:expense.id,expectedRevision:expense.revision}],confirmed:true}
  await db.prepare("CREATE TABLE fixture_insert_order(id TEXT, finals INTEGER)").run()
  await db.prepare(`CREATE TRIGGER fixture_record_insert AFTER INSERT ON participants BEGIN
    INSERT INTO fixture_insert_order VALUES (NEW.id,(SELECT count(*) FROM settlement_rounds WHERE room_id=NEW.room_id AND sealed=1)); END`).run()
  const [fin,add] = await Promise.all([
    post('race final',room.path+'/settlements',room.owner,finish,[201,409],headers),
    reserve(room,'Concurrent',[201,409]),
  ])
  if (!fin.round) {
    assert.ok(add.id)
    await post('final with refreshed roster',room.path+'/settlements',room.owner,finish,201,criteria((await read(room,room.owner)).room))
  }
  if (add.id) assert.equal(await db.prepare('SELECT finals FROM fixture_insert_order WHERE id=?').bind(add.id).first('finals'),0)
  else assert.equal(add.error.code,'profile_creation_finalized')
  assert.equal((await reserve(room,'After',409)).error.code,'profile_creation_finalized')
  assert.equal((await join(room,guest,{displayName:'New'},409)).error.code,'profile_creation_finalized')
  assert.deepEqual(await preview(room,guest,409),{error:{code:'profile_invitation_required'}})
  await join(room,guest,{participantId:otherFree.id,rosterVersion:stale.rosterVersion},404)
  await join(room,guest,{participantId:reserved.id,rosterVersion:stale.rosterVersion},404)
  // The forward migration also protects a stale Worker that still issues the old UPDATE.
  await assert.rejects(db.prepare('UPDATE participants SET guest_id=? WHERE id=?')
    .bind(guest.guestId,reserved.id).run(), /profile_invitation_required/)
  await issue(otherFree,room.owner,409)
  assert.equal((await preview(room,peer)).returning.allowed,false)
  assert.deepEqual(await issue(reserved,peer,404),{error:{code:'room_not_found'}})
  assert.deepEqual(await issue(reserved,guest,404),{error:{code:'room_not_found'}})
  await command('grant')
  assert.deepEqual(await issue(reserved,peer,404),{error:{code:'room_not_found'}})
  const granted=await preview(room,peer)
  assert.equal(granted.returning.allowed,true)
  const restored=await post('restore granted profile','/api/invitations/restore',peer,{token:room.token,rosterVersion:granted.rosterVersion,membershipVersion:granted.returning.membershipVersion})
  assert.equal(restored.participantId,linked.participantId)
  const old = await issue(reserved)
  const token = await issue(reserved,peer)
  assert.notEqual(old,token)
  await inspect(old,guest,404)
  await redeem(old,guest,404)
  await redeem(token,peer,404)
  await post('deny substitution','/api/invitations/join',guest,{profileToken:token,participantId:otherFree.id},400)
  const personalPreview = await inspect(token,guest)
  assert.deepEqual({...personalPreview, claimedDisplayNames:personalPreview.claimedDisplayNames.sort()}, {
    room:{id:room.room.id,name:room.room.name},profile:{id:reserved.id,displayName:'Макс'},
    finalized:true,claimedCount:2,claimedDisplayNames:['Existing','Owner'],
  })
  const competitor=await actor()
  const claims=await Promise.all([guest,competitor].map(receiver=>redeem(token,receiver,[200,404])))
  assert.equal(claims.filter(({participantId})=>participantId===reserved.id).length,1)
  for (const receiver of [guest,competitor]) {
    await inspect(token,receiver,404)
    await redeem(token,receiver,404)
  }
  assert.deepEqual(await issue(reserved,peer,409),{error:{code:'profile_invite_unavailable'}})
  const visitor=await actor()
  if (add.id) {
    // The concurrent creation may have won before finalization. Consume its separate grant too.
    const extra = await issue(add)
    const anotherGuest = await actor()
    await redeem(extra,anotherGuest)
  }
  const hidden = await preview(room,visitor,404)
  assert.deepEqual(hidden,await post('unknown invitation','/api/invitations/preview',visitor,{token:'z'.repeat(43),versioned:true},404))
  const del=await post('delete finalized room',room.path+'/delete',room.owner,undefined,[200,202])
  assert.equal(typeof del.purgePending,'boolean')
  await preview(room,guest,404)
  await redeem(token,guest,404)
  for (const path of ['', '/calculations','/expenses','/settlements','/invitation']) await call('deny deleted read',room.path+path,{actor:room.owner,status:404})
  const prior=await preview(other,guest)
  const otherRoster=await read(other,other.owner)
  const otherHeaders=criteria(otherRoster.room)
  const {expense:otherExpense}=await post('add expiry fixture expense',other.path+'/expenses',other.owner,
    {description:'Meal',amount:10000,payerId:other.room.participantId,consumerIds:[otherFree.id,other.room.participantId]},201,expenseHeaders(other.owner,otherHeaders))
  await post('seal expiry fixture',other.path+'/settlements',other.owner,
    {confirmed:true,selection:[{expenseId:otherExpense.id,expectedRevision:otherExpense.revision}]},201,otherHeaders)
  const expiringToken=await issue(otherFree,other.owner,201,other)
  await inspect(expiringToken,visitor)
  await db.prepare('UPDATE rooms SET created_at=unixepoch()-86400 WHERE id=?').bind(other.room.id).run()
  await preview(other,guest,404)
  await inspect(expiringToken,visitor,404)
  await redeem(expiringToken,visitor,404)
  await join(other,guest,{participantId:otherFree.id,rosterVersion:prior.rosterVersion},404)
  for (const path of ['', '/calculations','/expenses','/settlements','/invitation']) await call('deny expired read',other.path+path,{actor:other.owner,status:404})
  assert.equal(roster.participants.length,3)
}
