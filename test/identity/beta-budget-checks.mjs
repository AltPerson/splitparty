import assert from 'node:assert/strict'

export async function checkRoomBudgets(room, db, inRoom) {
  const headers = room.intent
  const owner = room.owner.id
  const member = room.actors[1]
  const fields = { description:'Expense', amount:1200, payerId:owner, consumerIds:[owner,member.id] }
  const add = (status=201) => inRoom(room,'add','/expenses',{method:'POST',headers,data:fields,status})
  const edit = (item,changes,status=200,actor=room.owner) => inRoom(room,'edit','/expenses/'+item.id,{
    method:'PATCH',actor,headers,status,data:{...fields,expectedRevision:item.revision,...changes}})
  const remove = (item,status=200) => inRoom(room,'delete','/expenses/'+item.id,{
    method:'DELETE',headers,status,data:{expectedRevision:item.revision}})
  const overview = () => inRoom(room,'verify overview','/expenses?include=active')
  const id = room.path.split('/').pop()
  const directAdd = () => db.prepare(`INSERT INTO expenses
    (id,room_id,description,amount,payer_id,consumer_ids,creator_id,last_actor_id,created_at,updated_at,revision,allocation_policy)
    VALUES ('guard-case',?,'direct',100,?,?,?,?,unixepoch(),unixepoch(),1,'payer_remainder_v1')`)
    .bind(id,owner,JSON.stringify([owner]),owner,owner).run()
  const items = []
  const first = (await add()).expense
  const second = (await add()).expense
  await edit(first,{consumerIds:[member.id,owner]})
  await edit(first,{amount:1600},403,member)
  await edit(first,{amount:1600,expectedRevision:first.revision+1},409)
  for (const [operation,action] of [['INSERT',()=>add(500)],['UPDATE',()=>edit(first,{amount:1100},500)]]) {
    await db.prepare('CREATE TRIGGER fixture_budget_rollback AFTER '+operation+" ON expenses BEGIN SELECT raise(ABORT,'test rollback'); END").run()
    await action()
    await db.prepare('DROP TRIGGER fixture_budget_rollback').run()
  }
  assert.deepEqual((await overview()).expenseUsage,{additions:2,edits:0})
  let latest = first
  for (let i=0;i<99;i++) latest = (await edit(latest,{amount:1201+i,description:'Updated '+i})).expense
  const editRace = await Promise.all([latest,second].map(item=>edit(item,{amount:5000},[200,409])))
  assert.equal(editRace.filter(r=>r.expense).length,1)
  assert.equal(editRace.find(r=>r.error).error.code,'beta_edit_limit')
  await assert.rejects(db.prepare('UPDATE expenses SET amount=amount+1,revision=revision+1 WHERE id=?').bind(first.id).run(),/beta_edit_limit/)
  items.push(...(await overview()).expenses)
  while (items.length<49) items.push((await add()).expense)
  const addRace = async code => {
    const results = await Promise.all([add([201,409]),add([201,409])])
    assert.equal(results.filter(r=>r.expense).length,1)
    assert.equal(results.find(r=>r.error).error.code,code)
    items.push(results.find(r=>r.expense).expense)
  }
  await addRace('expense_limit_reached')
  await assert.rejects(directAdd(),/expense_limit_reached/)
  const deleted = items.pop()
  await remove(deleted)
  assert.equal((await remove(deleted,409)).error.code,'expense_deleted')
  for (let i=0;i<10;i++) await remove(items.pop())
  for (let i=0;i<9;i++) items.push((await add()).expense)
  await addRace('beta_add_limit')
  await assert.rejects(directAdd(),/beta_add_limit/)
  await remove(items.pop())
  const current = await overview()
  assert.equal(current.expenses.length,48)
  assert.deepEqual(current.expenseUsage,{additions:60,edits:100})
  const selection = current.expenses.map(e=>({expenseId:e.id,expectedRevision:e.revision}))
  await inRoom(room,'completion at cap','/settlements',{method:'POST',headers,status:201,data:{selection,confirmed:true}})
  assert.equal((await remove(items[0],409)).error.code,'expense_finalized')
  assert.equal((await overview()).finalizedCount,48)
}
