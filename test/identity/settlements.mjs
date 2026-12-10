import assert from 'node:assert/strict'
import console from 'node:console'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { URL } from 'node:url'
import { calculateRoundBalances } from '../../domain/settlement.ts'

export function verifySettlementUpgrade() {
  const db = new DatabaseSync(':memory:')
  const apply = (name) => db.exec(readFileSync(new URL('../../migrations/' + name, import.meta.url), 'utf8'))
  try {
    for (const name of ['0001_guest_identity.sql', '0002_rooms.sql', '0003_expenses.sql']) apply(name)
    db.exec(`INSERT INTO guests VALUES ('guest', 1);
      INSERT INTO rooms VALUES ('room', 'guest', 'Legacy room', 1, NULL);
      INSERT INTO participants VALUES ('participant', 'room', 'guest', 'Owner', 'owner', 1, 1);
      INSERT INTO expenses (id, room_id, description, amount, payer_id, consumer_ids, creator_id, last_actor_id,
          created_at, updated_at, revision)
        VALUES ('expense', 'room', 'Legacy expense', 87, 'participant', '["participant"]', 'participant', 'participant', 1, 1, 1);
      UPDATE rooms SET closed_at = 2 WHERE id = 'room';`)
    const snapshot = () => ['rooms', 'expenses', 'expense_participant_refs']
      .map((table) => db.prepare('SELECT * FROM ' + table).all())
    const before = snapshot()
    apply('0004_settlement_rounds.sql')
    assert.deepEqual(snapshot(), before)
    assert.deepEqual(db.prepare('SELECT * FROM settlement_rounds').all(), [])
    assert.throws(() => db.exec("UPDATE rooms SET closed_at = NULL WHERE id = 'room'"), /room_closure_immutable/)
    db.exec(`INSERT INTO guests VALUES ('payer-guest', 1);
      INSERT INTO rooms VALUES ('active', 'guest', 'Legacy active room', 1, NULL);
      INSERT INTO participants VALUES ('creditor', 'active', 'guest', 'Creditor', 'creditor', 1, 1);
      INSERT INTO participants VALUES ('payer', 'active', 'payer-guest', 'Payer', 'payer', 1, 1);
      INSERT INTO participants VALUES ('relay', 'active', NULL, 'Relay', 'relay', 1, NULL);
      INSERT INTO expenses (id, room_id, description, amount, payer_id, consumer_ids, creator_id, last_actor_id,
          created_at, updated_at, revision)
        VALUES ('active-expense', 'active', 'Legacy finalized expense', 20,
          'creditor', '["relay"]', 'creditor', 'creditor', 1, 1, 1),
          ('relay-expense', 'active', 'Legacy intermediary expense', 20,
          'relay', '["payer"]', 'creditor', 'creditor', 1, 1, 1);
      INSERT INTO settlement_rounds (id, room_id, sequence, finalizer_participant_id, finalizer_guest_id,
          finalized_at, selection, balances)
        VALUES ('old-round', 'active', 1, 'creditor', 'guest', 2,
          '[{"expenseId":"active-expense","expectedRevision":1},{"expenseId":"relay-expense","expectedRevision":1}]',
          '[{"participantId":"creditor","balance":20},{"participantId":"payer","balance":-20},{"participantId":"relay","balance":0}]');`)
    const oldRound = db.prepare('SELECT * FROM settlement_rounds').all()
    apply('0005_payments.sql')
    assert.deepEqual(db.prepare('SELECT * FROM settlement_rounds').all(), oldRound)
    assert.deepEqual(db.prepare('SELECT * FROM payment_balance_versions').all(), [])
    db.exec(`INSERT INTO payments (id, room_id, from_participant_id, to_participant_id, amount, actor_guest_id,
      idempotency_key, balance_version, created_at) VALUES ('payment', 'active', 'payer', 'creditor', 20, 'payer-guest', 'key', 0, 3)`)
    assert.equal(db.prepare("SELECT version FROM payment_balance_versions WHERE room_id = 'active'").get().version, 1)
    assert.deepEqual(db.prepare('SELECT * FROM settlement_rounds').all(), oldRound)
    const ledger = () => ['payments', 'payment_audit', 'payment_balance_versions', 'expenses', 'settlement_rounds']
      .map((table) => db.prepare('SELECT * FROM ' + table).all())
    const legacy = ledger()
    assert.throws(() => apply('0006_bilateral_payments.sql'), /CHECK constraint failed/)
    assert.deepEqual(ledger(), legacy, 'Rejected cutover does not change or reclassify live legacy data')
    db.exec("UPDATE payments SET cancelled_at = 4 WHERE id = 'payment'")
    const [oldPayments, oldAudit] = ledger()
    apply('0006_bilateral_payments.sql')
    assert.deepEqual({ ...db.prepare('SELECT * FROM payments').get() }, { ...oldPayments[0], settlement_model: 'legacy_global' })
    assert.deepEqual(db.prepare('SELECT * FROM payment_audit').all(), oldAudit)
    assert.deepEqual(db.prepare('SELECT * FROM settlement_rounds').all(), oldRound)
    assert.equal(db.prepare("SELECT version FROM payment_balance_versions WHERE room_id = 'active'").get().version, 3)
    assert.equal(db.prepare("SELECT version FROM payment_balance_versions WHERE room_id = 'room'").get().version, 1)
    const insert = db.prepare(`INSERT INTO payments (id, room_id, from_participant_id, to_participant_id, amount, actor_guest_id,
      idempotency_key, balance_version, created_at, settlement_model)
      VALUES ('new', 'active', 'payer', 'relay', 20, 'payer-guest', 'new-key', ?, 5, ?)`)
    assert.throws(() => insert.run(3, 'legacy_global'), /bilateral_payment_required/)
    assert.throws(() => insert.run(2, 'bilateral'), /stale_payment_suggestion/)
    insert.run(3, 'bilateral')
    assert.throws(() => db.exec("UPDATE payments SET settlement_model = 'bilateral' WHERE id = 'payment'"), /payment_history_immutable/)

    const addInvite = db.prepare('INSERT INTO room_invitations (room_id, token) VALUES (?, ?)')
    addInvite.run('active', 'A'.repeat(43))
    addInvite.run('room', 'B'.repeat(43))
    const invitations = db.prepare('SELECT * FROM room_invitations ORDER BY room_id').all()
    apply('0007_room_invitation_codes.sql')
    assert.deepEqual(db.prepare('SELECT * FROM room_invitations ORDER BY room_id').all().map((row) => ({ ...row })),
      invitations.map((row) => ({ ...row, join_code: null })))
    assert.deepEqual(db.prepare('SELECT * FROM settlement_rounds').all(), oldRound)
    const beforeRounding = ledger()
    apply('0008_expense_allocation_policy.sql')
    const afterRounding = ledger()
    assert.deepEqual(afterRounding[0], beforeRounding[0], 'Cancelled legacy-global and active bilateral payment rows remain exact')
    assert.deepEqual(afterRounding[1], beforeRounding[1])
    assert.deepEqual(afterRounding[2], beforeRounding[2])
    assert.deepEqual(afterRounding[3].map((row) => ({ ...row })),
      beforeRounding[3].map((row) => ({ ...row, allocation_policy: 'legacy_id_v1' })))
    assert.deepEqual(afterRounding[4], beforeRounding[4])
  } finally {
    db.close()
  }
}

export async function testSettlements({ create, expectResponse, expectError, send }) {
  const [owner, editor, outsider] = await Promise.all([create(), create(), create()])
  const options = (guest, method = 'GET', data, headers) => ({ cookie: guest?.cookie, method, data, headers })
  const json = async (path, status, ...args) => (await expectResponse(path, status, options(...args))).json()
  const error = (path, status, code, ...args) => expectError(path, status, code, options(...args))
  const createRoom = async (guest) => {
    const { room, invitationUrl } = await json('/api/rooms', 201, guest, 'POST', { name: 'Settlement room', displayName: 'Owner' })
    const path = '/api/rooms/' + room.id
    return { id: room.id, ownerId: room.participantId, path, rounds: path + '/settlements',
      expenses: path + '/expenses', token: new URL(invitationUrl).hash.slice(1) }
  }
  const primary = await createRoom(owner)
  const other = await createRoom(outsider)
  const join = async (guest, displayName) => (await json('/api/invitations/join', 201, guest, 'POST', {
    token: primary.token, displayName,
  })).participantId
  const editorId = await join(editor, 'Editor')
  const { id: unclaimed } = await json(primary.path + '/participants', 201, owner, 'POST', { displayName: 'Unclaimed' })
  const addExpense = async (room, guest, amount = 17, payerId = room.ownerId, consumerIds = [room.ownerId]) =>
    (await json(room.expenses, 201, guest, 'POST', { description: 'Shared expense', amount, payerId, consumerIds })).expense
  const pending = async (room, guest = owner) => (await json(room.rounds + '/pending', 200, guest)).expenses
  const state = (room = primary) => json('/__fixture', 200, undefined, 'POST', { action: 'settlement-state', room: room.id })
  const picked = (...expenses) => expenses.map(({ id, revision }) => ({ expenseId: id, expectedRevision: revision }))
  const confirm = (...expenses) => ({ selection: picked(...expenses), confirmed: true })
  const detail = (room, id, guest = owner) => json(room.rounds + '/' + id, 200, guest)
  const ordered = (values) => [...values].sort((a, b) => a.expenseId < b.expenseId ? -1 : 1)
  async function probe(action, id, message, value) {
    assert.match((await json('/__fixture', 200, undefined, 'POST', { action, id, value })).error, message, action)
  }
  async function race(key, requests) {
    const responses = await Promise.all(requests.map(([path, guest, data]) =>
      send(path, options(guest, 'POST', data, { 'X-Test-Wave': key }))))
    for (const response of responses) assert.equal(response.headers.get('X-Test-Arrivals'), '2')
    return responses
  }
  // The fixture stops the Worker after its expense read and before its D1 batch.
  async function heldFinalize(key, room, guest, expenses, interleave) {
    const headers = { 'X-Test-Write-Hold': key }
    const request = send(room.rounds, options(guest, 'POST', confirm(...expenses), headers))
    // Observe failures on the in-flight request even if setup or interleaving fails.
    void request.catch(() => {})
    const hold = '/__write-hold'
    let progress
    try {
      for (let attempt = 0; attempt < 100; attempt++) {
        progress = await json(hold, 200, undefined, 'GET', undefined, headers)
        if (progress.arrived) break
        await delay(10)
      }
      assert.equal(progress?.arrived, true, 'Finalizer reached its write barrier')
      await interleave()
    } finally {
      await json(hold, 200, undefined, 'POST', undefined, headers)
    }
    return request
  }

  const a = await addExpense(primary, editor, 101, primary.ownerId, [unclaimed, primary.ownerId])
  const b = await addExpense(primary, editor, 80, editorId, [editorId, primary.ownerId])
  const originalB = b
  const tombstone = await addExpense(primary, owner)
  await json(primary.expenses + '/' + tombstone.id, 200, owner, 'DELETE', { expectedRevision: 1 })
  const foreign = await addExpense(other, outsider)
  const selected = confirm(b, a)
  for (const [path, method, body] of [
    [primary.rounds + '/pending', 'GET'],
    [primary.rounds + '/preview', 'POST', { selection: selected.selection }],
    [primary.rounds, 'POST', selected],
    [primary.rounds, 'GET'],
    [primary.rounds + '/' + randomUUID(), 'GET'],
  ]) {
    const headers = { 'X-Expected-Guest-Id': owner.guestId }
    await error(path, 409, 'identity_changed', editor, method, body, headers)
    await error(path, 409, 'identity_changed', outsider, method, body, headers)
    await error(path, 401, 'session_required', undefined, method, body, headers)
  }
  await error(primary.rounds, 400, 'invalid_expected_guest', editor, 'GET', undefined, { 'X-Expected-Guest-Id': 'bad-id' })
  assert.deepEqual((await state()).roundAudit, [])
  await error(primary.rounds, 401, 'session_required', undefined, 'POST', { ...selected, token: primary.token })
  await error(primary.rounds, 404, 'room_not_found', outsider, 'POST', selected)
  await error(primary.rounds + '/preview', 404, 'room_not_found', outsider, 'POST', { selection: selected.selection })
  await error(primary.rounds + '/pending', 404, 'room_not_found', outsider)
  await error(primary.rounds, 404, 'room_not_found', outsider)
  await error(primary.rounds, 403, 'settlement_organizer_required', editor, 'POST', selected)
  await error(primary.rounds, 400, 'confirmation_required', owner, 'POST', { selection: selected.selection })
  await error(primary.rounds, 400, 'confirmation_required', owner, 'POST', { ...selected, confirmed: false })
  await error(primary.rounds, 400, 'invalid_body', owner, 'POST', { ...selected, participantId: primary.ownerId })
  await error(primary.rounds, 400, 'invalid_body', owner, 'POST', confirm(a, a))
  await error(primary.rounds, 400, 'invalid_body', owner, 'POST', confirm())
  await error(primary.rounds, 404, 'settlement_expense_not_found', owner, 'POST', confirm(a, foreign))
  await error(other.rounds, 404, 'settlement_expense_not_found', outsider, 'POST', confirm(a))
  await error(primary.rounds, 409, 'settlement_selection_conflict', owner, 'POST', confirm(a, tombstone))
  assert.deepEqual((await pending(primary)).map(({ id }) => id), [a.id, b.id].sort())

  const preview = await json(primary.rounds + '/preview', 200, editor, 'POST', { selection: selected.selection })
  assert.deepEqual(preview.selection, ordered(selected.selection))
  assert.deepEqual(preview.balances, calculateRoundBalances([primary.ownerId, editorId, unclaimed], [a, b]))
  assert.deepEqual(new Map(preview.balances.map(({ participantId, balance }) => [participantId, balance])),
    new Map([[primary.ownerId, 10], [unclaimed, -50], [editorId, 40]]))
  assert.equal(preview.balances.reduce((total, row) => total + row.balance, 0), 0)
  assert.deepEqual((await json(primary.rounds, 200, editor)).rounds, [])

  let editedB
  const stale = await heldFinalize('stale-after-read', primary, owner, [a, b], async () => {
    const { description, payerId, consumerIds } = originalB
    editedB = (await json(primary.expenses + '/' + b.id, 200, editor, 'PATCH', {
      description, payerId, consumerIds, amount: 83, expectedRevision: b.revision,
    })).expense
  })
  assert.equal(stale.status, 409)
  assert.deepEqual(await stale.json(), { error: { code: 'settlement_selection_conflict' } })
  const before = await state()
  assert.equal(before.expenses.filter(({ settlement_round_id }) => settlement_round_id !== null).length, 0)
  assert.deepEqual(before.rounds, [])
  assert.deepEqual(before.roundAudit, [])
  for (const [fault, status, code] of [
    ['settlement-assignment', 409, 'settlement_selection_conflict'],
    ['settlement-seal', 500, 'settlement_operation_failed'],
    ['settlement-audit', 500, 'settlement_operation_failed'],
  ]) {
    await expectResponse('/__fixture', 204, options(undefined, 'POST', { action: 'fault', fault }))
    try {
      await error(primary.rounds, status, code, owner, 'POST', confirm(a, editedB))
      assert.deepEqual(await state(), before, fault + ' left partial state')
    } finally {
      await expectResponse('/__fixture', 204, options(undefined, 'POST', { action: 'clear' }))
    }
  }
  await probe('round-insert-invalid-balances', foreign.id, /invalid_settlement_balances/, randomUUID())
  assert.deepEqual(await state(), before)

  let late
  const changed = await heldFinalize('late-expense-after-read', primary, owner, [editedB, a], async () => {
    late = await addExpense(primary, editor)
  })
  assert.equal(changed.status, 409)
  assert.equal((await changed.json()).error.code, 'settlement_selection_conflict')
  assert.deepEqual((await state()).rounds, [])

  const all = [a, editedB, late]
  const attempts = await race('single-final', [
    [primary.rounds, owner, confirm(...all)], [primary.rounds, owner, confirm(...all)],
  ])
  assert.deepEqual(attempts.map(r => r.status).sort(), [201, 409])
  const { round: first } = await attempts.find(r => r.ok).json()
  assert.equal(first.sequence, 1)
  assert.equal(first.finalizedByParticipantId, primary.ownerId)
  assert.equal(first.expenseCount, all.length)
  const history = await detail(primary, first.id)
  assert.deepEqual(history.selection, ordered(picked(...all)))
  assert.deepEqual(history.expenses, [...all].sort((x, y) => x.id < y.id ? -1 : 1)
    .map(expense => ({ ...expense, settlementRoundId: first.id })))
  assert.deepEqual(history.balances, calculateRoundBalances([primary.ownerId, editorId, unclaimed], all))
  assert.equal(history.balances.reduce((total, row) => total + row.balance, 0), 0)
  assert.deepEqual(history.audit, { action: 'round_finalized', actorParticipantId: primary.ownerId, occurredAt: first.finalizedAt })
  assert.deepEqual(await pending(primary), [])
  const saved = await state()
  assert.equal(saved.roundAudit.length, 1)
  assert.equal(saved.roundAudit[0].actor_guest_id, owner.guestId)
  assert.equal(saved.rounds[0].sealed, 1)
  await error(other.rounds + '/' + first.id, 404, 'settlement_round_not_found', outsider)
  await error(primary.rounds + '/' + first.id, 404, 'room_not_found', outsider)
  await error(primary.rounds, 409, 'settlement_selection_conflict', owner, 'POST', confirm(a))
  await error(primary.expenses + '/' + a.id, 409, 'expense_finalized', editor, 'DELETE', { expectedRevision: a.revision })
  await error(primary.expenses + '/' + a.id, 409, 'expense_finalized', editor, 'PATCH', {
    expectedRevision: a.revision, description: a.description, amount: a.amount + 1, payerId: a.payerId, consumerIds: a.consumerIds,
  })
  for (const [action, id, message, value] of [
    ['expense-assign-round', foreign.id, /expense_round_assignment_forbidden/, first.id],
    ['expense-assign-round', a.id, /expense_history_immutable/, randomUUID()],
    ['expense-insert-assigned', foreign.id, /invalid_initial_expense/, randomUUID()],
    ['expense-change-finalized', a.id, /expense_history_immutable/],
    ['expense-clear-round', a.id, /expense_history_immutable/],
    ['expense-replace', a.id, /beta_finalized/],
    ['expense-replace-ref', a.id, /expense_history_immutable/],
    ['expense-delete-ref', a.id, /expense_history_immutable/],
    ['round-change-sequence', first.id, /settlement_history_immutable/],
    ['round-change-balances', first.id, /settlement_history_immutable/],
    ['round-reopen', first.id, /settlement_history_immutable/],
    ['round-delete', first.id, /settlement_history_immutable/],
    ['round-replace', first.id, /beta_finalized/],
    ['round-replace-sequence', first.id, /beta_finalized/, randomUUID()],
    ['round-replace-audit', first.id, /settlement_audit_immutable/],
    ['round-delete-audit', first.id, /settlement_audit_immutable/],
  ]) await probe(action, id, message, value)
  assert.deepEqual(await state(), saved)

  assert.deepEqual(await detail(primary, first.id, editor), history)
  const beforeRevoke = await state(other)
  const revoked = await heldFinalize('session-revoked-after-read', other, outsider, [foreign], async () => {
    await expectResponse('/api/session', 204, options(outsider, 'DELETE'))
  })
  assert.equal(revoked.status, 401)
  assert.deepEqual(await revoked.json(), { error: { code: 'session_required' } })
  assert.deepEqual(await state(other), beforeRevoke)
  console.log('Settlements D1 passed: full selection, rounding, stale revisions, concurrent additions/finalization, rollback and immutable history.')
}
