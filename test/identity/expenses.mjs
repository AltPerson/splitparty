import { createHash, randomUUID } from 'node:crypto'
import { expenseCreateProtocol, financialProtocolHeader, financialProtocol } from '../../domain/financial-protocol.ts'
import assert from 'node:assert/strict'
import console from 'node:console'
import { URL } from 'node:url'
import { calculateRoundBalances } from '../../domain/settlement.ts'

export async function testExpenses({ create, expectResponse, expectError, send }) {
  const [owner, editor, outsider] = await Promise.all([create(), create(), create()])
  const options = (guest, method = 'GET', data) => ({ cookie: guest?.cookie, method, data })
  const json = async (path, status, guest, method, data) => (await expectResponse(path, status, options(guest, method, data))).json()
  const error = (path, status, code, guest, method, data) => expectError(path, status, code, options(guest, method, data))
  const makeRoom = (guest) => json('/api/rooms', 201, guest, 'POST', { name: 'Expense room', displayName: 'Organizer' })
  const primary = await makeRoom(owner)
  const other = await makeRoom(outsider)
  const room = '/api/rooms/' + primary.room.id
  const list = room + '/expenses'
  const audit = room + '/audit'
  const otherList = '/api/rooms/' + other.room.id + '/expenses'
  const token = new URL(primary.invitationUrl).hash.slice(1)
  const { participantId: editorId } = await json('/api/invitations/join', 201, editor, 'POST', { token, displayName: 'Editor' })
  const add = (displayName) => json(room + '/participants', 201, owner, 'POST', { displayName })
  const { id: unclaimed } = await add('Unclaimed')
  const { id: extra } = await add('Extra')
  const ownerId = primary.room.participantId
  const outsiderId = other.room.participantId
  const consumers = [unclaimed, ownerId].sort()
  const original = { description: '  Road trip  ', amount: 101, payerId: editorId, consumerIds: [...consumers].reverse() }
  const fixture = (action, data) => json('/__fixture', 200, undefined, 'POST', { action, ...data })
  const state = () => fixture('expense-state', { room: primary.room.id })
  const addExpense = async (guest, data = original) => (await json(list, 201, guest, 'POST', data)).expense
  async function withFault(fault, work) {
    await expectResponse('/__fixture', 204, options(undefined, 'POST', { action: 'fault', fault }))
    try { await work() } finally { await expectResponse('/__fixture', 204, options(undefined, 'POST', { action: 'clear' })) }
  }
  async function race(path, method, wave, requests, statuses, conflict) {
    const responses = await Promise.all(requests.map(([guest, data]) => send(path, {
      ...options(guest, method, data), headers: { 'X-Test-Wave': wave },
    })))
    assert.deepEqual(responses.map((r) => r.status).sort(), statuses)
    for (const response of responses) assert.equal(response.headers.get('X-Test-Arrivals'), '2')
    assert.deepEqual(await responses.find((r) => r.status === 409).json(), { error: { code: conflict } })
    const winner = responses.findIndex((r) => r.ok)
    return { winner, expense: (await responses[winner].json()).expense }
  }

  await error(list, 401, 'session_required')
  await error(list, 404, 'room_not_found', outsider)
  assert.equal((await expectResponse(audit, 404, options(owner))).status, 404)
  await error(list, 404, 'room_not_found', outsider, 'POST', { ...original, token })
  await expectError(list, 401, 'session_required', {
    method: 'POST', data: { ...original, token }, headers: { 'X-Participant-Id': unclaimed },
  })
  await expectError(list, 403, 'invalid_origin', { ...options(editor, 'POST', original), from: 'https://other.example' })
  await expectError(list, 413, 'body_too_large', {
    ...options(editor, 'POST'), body: ' '.repeat(32 * 1024 + 1), headers: { 'Content-Type': 'application/json' },
  })
  for (const invalid of [
    { amount: 0 }, { amount: 0.5 }, { amount: '100' }, { amount: 100_000_001 },
    { description: ' ' }, { description: 'a'.repeat(161) }, { description: 'text\u0000text' },
    { consumerIds: [] }, { consumerIds: [ownerId, ownerId] }, { payerId: 'invalid' },
    { guestId: owner.guestId }, { actorId: ownerId }, { participantId: unclaimed },
  ]) await error(list, 400, 'invalid_body', editor, 'POST', { ...original, ...invalid })
  for (const invalid of [{ payerId: outsiderId }, { consumerIds: [ownerId, outsiderId] }]) {
    await error(list, 400, 'invalid_participants', editor, 'POST', { ...original, ...invalid })
  }
  const empty = await state()
  assert.deepEqual(empty, { expenses: [], refs: [] })
  await withFault('expense-reference', async () => {
    await error(list, 500, 'expense_operation_failed', editor, 'POST', original)
    assert.deepEqual(await state(), empty, 'Failed creation left a row or audit')
  })

  await testKeyedCreate()
  async function testKeyedCreate() {
    const host = await create()
    const {room:created,invitationUrl} = await makeRoom(host)
    const room = '/api/rooms/'+created.id
    const list = room+'/expenses'
    const state = () => fixture('expense-state',{room:created.id})
    const {participantId:editorId} = await json('/api/invitations/join',201,editor,'POST',{
      token:new URL(invitationUrl).hash.slice(1),displayName:'Editor'})
    const ownerId = created.participantId
    const {id:unclaimed} = await json(room+'/participants',201,host,'POST',{displayName:'Guest'})
    const consumers = [ownerId,unclaimed].sort()
    const original = {description:'Other',amount:101,payerId:editorId,consumerIds:[...consumers].reverse()}
    const { membershipVersion, rosterVersion } = (await json(room, 200, editor)).room
    const headers = {
      [financialProtocolHeader]: expenseCreateProtocol,
      'Idempotency-Key': randomUUID(),
      'X-Expected-Guest-Id': editor.guestId,
      'X-Membership-Version': String(membershipVersion),
      'X-Roster-Version': String(rosterVersion),
    }
    const keyed = (data, overrides = {}) => ({
      ...options(editor, 'POST', data), finance: false, headers: { ...headers, ...overrides },
    })

    async function checkCreateGuards() {
      for (const [field, status, code] of [
        [financialProtocolHeader, 409, 'financial_client_update_required'],
        ['X-Expected-Guest-Id', 400, 'invalid_expected_guest'],
        ['X-Membership-Version', 409, 'membership_changed'],
        ['X-Roster-Version', 409, 'membership_changed'],
        ['Idempotency-Key', 400, 'invalid_operation_id'],
      ]) {
        const request = keyed(original)
        delete request.headers[field]
        await expectError(list, status, code, request)
      }

      // A supplied guest ID is checked before room access. A missing ID is rejected after protocol negotiation.
      const v4Headers = { [financialProtocolHeader]: financialProtocol }
      await expectError(list, 409, 'financial_client_update_required', keyed(original, v4Headers))
      const mismatchedGuest = keyed(original, { ...v4Headers, 'X-Expected-Guest-Id': host.guestId })
      await expectError(list, 409, 'identity_changed', mismatchedGuest)
      await expectError(list, 409, 'identity_changed', { ...mismatchedGuest, cookie: outsider.cookie })

      const withoutExpectedGuest = keyed(original, v4Headers)
      delete withoutExpectedGuest.headers['X-Expected-Guest-Id']
      await expectError(list, 404, 'room_not_found', { ...withoutExpectedGuest, cookie: outsider.cookie })
      const upgrade = await expectResponse(list, 409, withoutExpectedGuest)
      assert.equal(upgrade.headers.get(financialProtocolHeader), expenseCreateProtocol)
      assert.deepEqual(await upgrade.json(), { error: { code: 'financial_client_update_required' } })

      // v5 requires both versions even before the first membership change.
      const missingVersions = keyed(original)
      delete missingVersions.headers['X-Membership-Version']
      delete missingVersions.headers['X-Roster-Version']
      await expectError(list, 409, 'membership_changed', missingVersions)

      const partial = keyed(original, { 'X-Membership-Version': 'bad' })
      delete partial.headers['X-Roster-Version']
      await expectError(list, 409, 'membership_changed', partial)
      await expectError(list, 400, 'invalid_body', keyed(original, { 'X-Membership-Version': 'bad' }))
      await expectError(list, 400, 'invalid_body', keyed(original, { 'X-Roster-Version': '9007199254740992' }))

      const stale = { 'X-Roster-Version': String(rosterVersion + 1) }
      await expectError(list, 409, 'membership_changed', keyed(original, stale))
      // A stale version wins even before the Worker attempts to parse JSON.
      await expectError(list, 409, 'membership_changed', {
        ...keyed(undefined, { ...stale, 'Content-Type': 'application/json' }), body: '{',
      })

      await expectError(list, 400, 'invalid_body', keyed({}, { 'Idempotency-Key': 'invalid' }))
      await expectError(list, 400, 'invalid_operation_id', keyed(original, { 'Idempotency-Key': 'invalid' }))
    }

    const initialRows = await state()
    assert.deepEqual(initialRows, { expenses: [], refs: [] })
    const initialOverview = await json(list + '?include=active', 200, editor)
    await checkCreateGuards()
    assert.deepEqual(await state(), initialRows)
    assert.deepEqual(await json(list + '?include=active', 200, editor), initialOverview)

    const purchase = { ...original, description:'  Cafe\u0301  ', amount:12300 }
    const replay = keyed({ ...purchase, description:'Café', consumerIds:consumers })
    await withFault('expense-reference', async () => {
      await expectError(list,500,'expense_operation_failed',keyed(purchase))
      assert.deepEqual(await state(), initialRows)
    })
    const rolledBack = await json(list+'?include=active',200,editor)
    assert.equal(rolledBack.syncRevision, initialOverview.syncRevision)
    assert.deepEqual(rolledBack.expenseUsage, initialOverview.expenseUsage)

    const results = await Promise.all([purchase,replay.data].map(data => send(list,keyed(data,{'X-Test-Wave':'same-key'}))))
    assert.deepEqual(results.map(r=>r.status).sort(),[200,201])
    for (const result of results) {
      assert.equal(result.headers.get('X-Test-Arrivals'),'2')
      assert.equal(result.headers.get(financialProtocolHeader),expenseCreateProtocol)
    }
    const [a,b] = await Promise.all(results.map(r=>r.json()))
    assert.deepEqual(a,b)
    assert.equal(a.expense.description,'Café')
    assert.equal(JSON.stringify(a).includes(headers['Idempotency-Key']),false)
    const after = await json(list+'?include=active',200,editor)
    assert.equal(after.syncRevision, initialOverview.syncRevision + 1)
    assert.equal(after.expenseUsage.additions,1)
    assert.deepEqual(after.expenses,[a.expense])
    const stored = (await state()).expenses
    assert.equal(stored.length,1)
    const digest = createHash('sha256').update(JSON.stringify(['Café',12300,editorId,consumers])).digest('hex')
    assert.equal(stored[0].operation_hash,digest)
    assert.equal(JSON.stringify([a,after]).includes(digest),false)
    const balancesAfter = calculateRoundBalances([ownerId,unclaimed,editorId],after.expenses)
    assert.equal(balancesAfter.find(row=>row.participantId===editorId).balance,12300)
    const lost = await expectResponse(list,200,keyed(purchase,{'X-SplitParty-Overview':'1','X-Test-Capacity':'1','X-Test-Receipt-Read-Failure':'1'}))
    assert.deepEqual(await lost.json(),{...a,overview:null})
    const path = list+'/'+a.expense.id
    const changed = await json(path,200,editor,'PATCH',{ ...original,expectedRevision:1 })
    assert.deepEqual(await (await expectResponse(list,200,replay)).json(),changed)
    await expectError(list,409,'expense_operation_conflict',keyed(original))
    await json(path,200,editor,'DELETE',{expectedRevision:2})
    await expectError(list, 409, 'expense_operation_conflict', keyed(original))
    await expectError(list, 409, 'expense_deleted', replay)
    assert.deepEqual((await json(list,200,editor)).expenses,[])
    const independent = await json(list,201,editor,'POST',purchase)
    assert.notEqual(independent.expense.id,a.expense.id)
    await json(list+'/'+independent.expense.id,200,editor,'DELETE',{expectedRevision:1})

    const competing = { 'Idempotency-Key':randomUUID(), 'X-Test-Wave':'changed-purchase' }
    const responses = await Promise.all([purchase,original].map(data=>send(list,keyed(data,competing))))
    assert.deepEqual(responses.map(r=>r.status).sort(),[201,409])
    assert.deepEqual(await responses.find(r=>r.status===409).json(),{error:{code:'expense_operation_conflict'}})
    const winner = await responses.find(r=>r.ok).json()
    assert.deepEqual((await json(list,200,editor)).expenses,[winner.expense])

    const sameKey = { 'Idempotency-Key': headers['Idempotency-Key'] }
    const distinctActor = await expectResponse(list,201,{...options(host,'POST',purchase),headers:sameKey})
    assert.notEqual((await distinctActor.json()).expense.id,a.expense.id)
    const third = await makeRoom(await create())
    const joined = await json('/api/invitations/join',201,editor,'POST',{
      token:new URL(third.invitationUrl).hash.slice(1),displayName:'Editor'})
    const distinctRoom = await expectResponse('/api/rooms/'+third.room.id+'/expenses',201,
      {...options(editor,'POST',{...purchase,payerId:joined.participantId,consumerIds:[third.room.participantId]}),headers:sameKey})
    assert.notEqual((await distinctRoom.json()).expense.id,a.expense.id)
  }

  const createdReceipt = await (await expectResponse(list,201,{...options(editor,'POST',original),
    headers:{'X-SplitParty-Overview':'1','X-Test-Capacity':'1','X-Test-Receipt-Read-Failure':'1'}})).json()
  assert.equal(createdReceipt.overview,null)
  const created = createdReceipt.expense
  const detail = list + '/' + created.id
  const get = async (guest = editor) => (await json(detail, 200, guest)).expense
  assert.deepEqual(created, {
    id: created.id, roomId: primary.room.id, description: 'Road trip', amount: 101, payerId: editorId,
    allocationPolicy: 'payer_remainder_v1',
    consumerIds: consumers, createdByParticipantId: editorId, createdAt: created.createdAt, updatedAt: created.createdAt,
    revision: 1, deletedAt: null, settlementRoundId: null,
  })
  assert.equal(Number.isInteger(created.createdAt), true)
  assert.deepEqual(await get(owner), created)
  assert.deepEqual((await json(list, 200, editor)).expenses, [created])
  const beforeMismatch = await state()
  for (const [path, method, data] of [
    [list, 'GET'], [detail, 'GET'], [list, 'POST', original],
    [detail, 'PATCH', { ...original, expectedRevision: 1 }],
    [detail, 'DELETE', { expectedRevision: 1 }],
  ]) {
    await expectError(path, 409, 'identity_changed', {
      ...options(editor, method, data), headers: { 'X-Expected-Guest-Id': owner.guestId },
    })
    await expectError(path, 401, 'session_required', {
      ...options(undefined, method, data), headers: { 'X-Expected-Guest-Id': owner.guestId },
    })
  }
  await expectError(list, 400, 'invalid_expected_guest', { ...options(editor), headers: { 'X-Expected-Guest-Id': 'bad-id' } })
  await expectError(list, 409, 'identity_changed', { ...options(outsider), headers: { 'X-Expected-Guest-Id': owner.guestId } })
  assert.deepEqual(await state(), beforeMismatch, 'Identity mismatches wrote an expense, reference, or audit event')
  const balances = calculateRoundBalances([ownerId, unclaimed, editorId], [await get()])
  const expected = new Map([[editorId, 100], [consumers[0], -50], [consumers[1], -50]])
  assert.deepEqual(balances, [...expected.keys()].sort().map((participantId) => ({ participantId, balance: expected.get(participantId) })))
  assert.equal((await state()).expenses[0].last_actor_id, editorId)
  await error(detail, 404, 'room_not_found', outsider)
  await error(otherList + '/' + created.id, 404, 'expense_not_found', outsider)
  await error(otherList + '/' + created.id, 404, 'expense_not_found', outsider, 'PATCH', { ...original, expectedRevision: 1 })
  await error(detail, 400, 'invalid_body', editor, 'DELETE', { expectedRevision: '1' })
  await error(detail, 400, 'invalid_body', editor, 'PATCH', original)
  await error(detail, 400, 'invalid_participants', editor, 'PATCH', { ...original, payerId: outsiderId, expectedRevision: 1 })

  const edited = { description: 'Groceries', amount: 205, payerId: ownerId, consumerIds: [extra, editorId], expectedRevision: 1 }
  await error(detail, 403, 'expense_creator_required', owner, 'PATCH', edited)
  // v4 validates a supplied version even when the other one is absent.
  await expectError(detail, 400, 'invalid_body', {
    ...options(editor, 'PATCH', edited), headers: { 'X-Membership-Version': 'bad' },
  })
  const beforeEdit = await state()
  await withFault('expense-reference', async () => {
    await error(detail, 500, 'expense_operation_failed', editor, 'PATCH', edited)
    assert.deepEqual(await state(), beforeEdit, 'Late reference failure left changes to inputs, revision, refs or audit')
  })
  const receipt = await (await expectResponse(detail,200,{...options(editor,'PATCH',edited),headers:{'X-SplitParty-Overview':'1'}})).json()
  const observed = await json(list+'?include=active',200,editor)
  assert.deepEqual(receipt.overview,observed)
  const corrected = receipt.expense
  assert.equal(corrected.revision, 2)
  const savedState = await state()
  const unchanged = await json(detail, 200, editor, 'PATCH', {
    ...edited, expectedRevision: 2, description: '  Groceries  ', consumerIds: [...edited.consumerIds].reverse(),
  })
  assert.deepEqual(unchanged.expense, corrected)
  assert.deepEqual(await state(), savedState, 'No-op save must preserve revision, actor, history and references')
  await error(detail, 409, 'stale_expense_revision', editor, 'PATCH', edited)
  assert.equal(corrected.createdByParticipantId, editorId)
  assert.deepEqual(corrected.consumerIds, [...edited.consumerIds].sort())
  assert.deepEqual((await state()).refs.map(({participant_id}) => participant_id).sort(),
    [...new Set([corrected.payerId, ...corrected.consumerIds])].sort())
  const editRequests = [
    [editor, { ...edited, expectedRevision: 2, amount: 206, consumerIds: [extra, ownerId] }],
    [editor, { ...edited, expectedRevision: 2, amount: 207, consumerIds: [extra, unclaimed] }],
  ]
  const result = await race(detail, 'PATCH', 'edit-expense-at-one-revision', editRequests, [200, 409], 'stale_expense_revision')
  const raced = result.expense
  assert.equal(raced.revision, 3)
  assert.equal(raced.amount, editRequests[result.winner][1].amount)
  assert.deepEqual(raced.consumerIds, [...editRequests[result.winner][1].consumerIds].sort())
  assert.deepEqual(await get(), raced)
  const afterRace = await state()
  assert.equal(afterRace.expenses[0].last_actor_id, editorId)
  await error(detail, 409, 'stale_expense_revision', editor, 'PATCH', { ...edited, expectedRevision: 2 })
  await error(detail, 409, 'stale_expense_revision', editor, 'DELETE', { expectedRevision: 2 })
  assert.deepEqual(await state(), afterRace, 'Stale mutations changed saved data')
  for (const [action, message] of [
    ['expense-assign-round', /expense_round_assignment_forbidden/],
    ['expense-replace', /expense_replacement_forbidden/],
    ['expense-hard-delete', /expense_history_immutable/],
  ]) assert.match((await fixture(action, {
    id: created.id, ...(action === 'expense-assign-round' ? { value: 'future-round' } : {}),
  })).error, message)
  assert.deepEqual(await state(), afterRace)

  await withFault('expense-reference-delete', async () => {
    await error(detail, 500, 'expense_operation_failed', editor, 'DELETE', { expectedRevision: 3 })
    assert.deepEqual(await state(), afterRace, 'Failed deletion left a tombstone or audit')
  })
  const tombstone = (await json(detail, 200, editor, 'DELETE', { expectedRevision: 3 })).expense
  assert.equal(tombstone.revision, 4)
  assert.deepEqual(Object.keys(tombstone).sort(), ['deletedAt', 'id', 'revision', 'roomId'])
  assert.deepEqual(await get(owner), tombstone)
  const deleted = await state()
  assert.equal(deleted.expenses.length, 1)
  assert.deepEqual(deleted.refs.map(({participant_id}) => participant_id), [raced.payerId])
  await error(detail, 409, 'expense_deleted', editor, 'DELETE', { expectedRevision: 3 })
  await error(detail, 409, 'expense_deleted', editor, 'PATCH', { ...edited, expectedRevision: 4 })
  assert.deepEqual(await state(), deleted)

  // Fill to 49 occupied slots, excluding the tombstone. Race for the final slot.
  for (let offset = 0; offset < 49; offset += 8) {
    await Promise.all(Array.from({ length: Math.min(8, 49 - offset) }, (_, index) =>
      addExpense(editor, { ...original, description: 'Fill ' + (offset + index), amount: 100_000_000 })))
  }
  assert.equal((await json(list+'?include=active',200,owner)).expenses.length,49)
  const finalSlot = await race(list, 'POST', 'last-expense-slot',
    [[owner, original], [editor, original]], [201, 409], 'expense_limit_reached')
  await error(list, 409, 'expense_limit_reached', editor, 'POST', original)
  const historical = await state()
  assert.equal(historical.expenses.length, 51)
  assert.equal(historical.expenses.filter((row) => row.deleted_at !== null).length, 1)
  const all = (await json(list, 200, editor)).expenses
  assert.equal(all.length, 50)
  assert.equal(all.find((item) => item.id === tombstone.id), undefined)
  assert.ok(all.some((item) => item.id === finalSlot.expense.id))
  // A UUID for an unclaimed profile never acts as a membership. Existing Room
  // API uniqueness errors and claims still work after expense rows exist.
  await error(room + '/participants', 409, 'name_taken', owner, 'POST', { displayName: 'Unclaimed' })
  assert.equal((await json('/api/invitations/join', 200, outsider, 'POST', { token, participantId: unclaimed })).participantId, unclaimed)
  assert.deepEqual(await get(outsider), tombstone)
  const selection = all.filter((item) => item.deletedAt === null)
    .map(({ id, revision }) => ({ expenseId: id, expectedRevision: revision }))
  const { round } = await json(room + '/settlements', 201, owner, 'POST', { selection, confirmed: true })
  const sealedOverview = await json(list+'?include=active',200,owner)
  assert.equal(sealedOverview.finalizedCount,50)
  assert.deepEqual(sealedOverview.expenses,[])
  await error(list,409,'beta_finalized',owner,'POST',original)
  const finalized = await state()
  assert.deepEqual(finalized.refs, historical.refs)
  const finalAuthor = finalSlot.winner === 0 ? owner : editor
  await error(list + '/' + finalSlot.expense.id, 409, 'expense_finalized', finalAuthor, 'DELETE', { expectedRevision: 1 })
  for (const member of [owner, editor]) {
    await error(list, 409, 'beta_finalized', member, 'POST', original)
    assert.deepEqual((await json(list, 200, member)).expenses,
      all.map((expense) => expense.deletedAt === null ? { ...expense, settlementRoundId: round.id } : expense))
  }
  assert.deepEqual(await state(), finalized)
  // Pause after the narrow impact preflight and before the atomic financial batch.
  for (const cutoff of ['leave','revoke','expire']) {
    const [organizer, guest] = await Promise.all([create(),create()])
    const saved = await makeRoom(organizer)
    const root = '/api/rooms/'+saved.room.id
    const joined = await json('/api/invitations/join',201,guest,'POST',{token:new URL(saved.invitationUrl).hash.slice(1),displayName:'Editor'})
    const fields = {description:'Initial',amount:100,payerId:joined.participantId,consumerIds:[joined.participantId]}
    const {expense:item} = await json(root+'/expenses',201,guest,'POST',fields)
    const path = root+'/expenses/'+item.id
    const {room: actor} = await json(root,200,guest)
    const headers = {'X-Test-Write-Hold':'financial-cutoff-'+cutoff}
    const pending = send(path,{...options(guest,'PATCH',{...fields,description:'Late',expectedRevision:1}),headers})
    try {
      let arrived = false
      for (let index=0;index<100 && !arrived;index++) {
        arrived = (await (await expectResponse('/__write-hold',200,{headers})).json()).arrived
      }
      assert.ok(arrived,'Reached write after preflight')
      if (cutoff === 'leave') await json(root+'/membership',200,guest,'POST',{action:'leave',actorVersion:actor.membershipVersion,rosterVersion:actor.rosterVersion})
      else if (cutoff === 'revoke') await expectResponse('/api/session',204,options(guest,'DELETE'))
      else await expectResponse('/__fixture',204,options(undefined,'POST',{action:'capacity-expire-room',room:saved.room.id}))
    } finally { await expectResponse('/__write-hold',200,{method:'POST',headers}) }
    const denied = await pending
    assert.equal(denied.status,404)
    assert.deepEqual(await denied.json(),{error:{code:'expense_not_found'}})
    if (cutoff !== 'expire') assert.deepEqual((await json(path,200,organizer)).expense,item)
  }
  console.log('Expenses D1 integration passed: author-scoped revisions, 3 rollback probes, SQL history guards, 50 occupied slots, compact recovery, sealed settlement inputs.')
}
