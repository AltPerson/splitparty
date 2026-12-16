import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import console from 'node:console'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { financialProtocolHeader } from '../../domain/financial-protocol.ts'

const id = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
const [adaGuest, benGuest, room, ada, ben, cam, old, pending, tombstone, round, paid, cancelled,
  closedRoom, closedOwner, unassigned, legacyCancelled, closedConsumer] = Array.from({ length: 17 }, (_, i) => id(i + 100))
const interruptedRoom = id(150)
const interruptedOwner = id(151)
const interruptedProfile = id(152)
const adaToken = 'A'.repeat(43)
const benToken = 'B'.repeat(43)
const legacyRecovery = 'R'.repeat(43)
const proofKey = 'historical-payment'
const legacyKey = 'legacy-global-cancelled'
const consumers = JSON.stringify([ada, ben, cam])
const rows = ['expenses', 'expense_audit', 'expense_participant_refs',
  'settlement_rounds', 'settlement_audit', 'payments', 'payment_audit', 'payment_balance_versions']

// Populate the old 100-slot schema before the beta write quotas exist.
function legacyUsageSql(count, tokenHash) {
  const guest = id(1000 + count)
  const room = id(2000 + count)
  const owner = id(3000 + count)
  const other = id(4000 + count)
  return `
    INSERT INTO guests VALUES ('${guest}', 1);
    INSERT INTO guest_sessions(token_hash,guest_id,created_at,idle_expires_at,absolute_expires_at)
      VALUES ('${tokenHash}','${guest}',unixepoch(),unixepoch()+86400,unixepoch()+86400);
    INSERT INTO rooms(id,organizer_guest_id,name,created_at) VALUES ('${room}','${guest}','Legacy ${count}',unixepoch());
    INSERT INTO participants(id,room_id,guest_id,display_name,normalized_name,created_at,claimed_at) VALUES
      ('${owner}','${room}','${guest}','Owner','owner',1,1), ('${other}','${room}',NULL,'Guest','guest',1,NULL);
    WITH RECURSIVE items(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM items WHERE n<${count})
    INSERT INTO expenses(id,room_id,description,amount,payer_id,consumer_ids,creator_id,last_actor_id,created_at,updated_at,revision,allocation_policy)
      SELECT printf('00000000-0000-4000-8000-%012d',${count * 1000}+n),'${room}','Item '||n,100,
        '${owner}','["${other}"]','${owner}','${owner}',1,1,1,'payer_remainder_v1' FROM items;
    ${count === 100 ? `
    UPDATE expenses SET amount=101, revision=2, updated_at=2 WHERE room_id='${room}';
    UPDATE expenses SET amount=100, revision=3, updated_at=3 WHERE id='${id(100002)}';
    INSERT INTO settlement_rounds(id,room_id,sequence,finalizer_participant_id,finalizer_guest_id,finalized_at,selection,balances)
      VALUES ('${id(5000)}','${room}',1,'${owner}','${guest}',4,
        '[{"expenseId":"${id(100001)}","expectedRevision":2}]',
        '[{"participantId":"${owner}","balance":101},{"participantId":"${other}","balance":-101}]');` : ''}
  `
}

export function prepareAllocationUpgrade(directory) {
  const work = join(directory, 'upgrade-fixture')
  const migrations = join(work, 'migrations')
  const config = join(work, 'wrangler.json')
  const repository = fileURLToPath(new URL('../../', import.meta.url))
  mkdirSync(migrations, { recursive: true })
  writeFileSync(config, JSON.stringify({
    name: 'splitparty-allocation-upgrade', compatibility_date: '2026-11-23',
    d1_databases: [{ binding: 'DB', database_name: 'splitparty-identity',
      database_id: '00000000-0000-4000-8000-000000000003', migrations_dir: './migrations', remote: false }],
  }))
  function wrangler(args) {
    const result = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'd1',
      ...args, '--config', config, '--local', '--persist-to', directory], {
      cwd: repository, encoding: 'utf8', timeout: process.platform === 'win32' ? 120_000 : 45_000, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    })
    assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr)
    return result.stdout
  }
  const baseline = readdirSync(join(repository, 'migrations')).filter((name) => /^000[1-7]_.*\.sql$/.test(name)).sort()
  assert.equal(baseline.length, 7)
  function apply(names) {
    for (const name of names) copyFileSync(join(repository, 'migrations', name), join(migrations, name))
    return wrangler(['migrations', 'apply', 'DB'])
  }
  const execute = (sql) => JSON.parse(wrangler(['execute', 'DB', '--json', '--command', sql]))
  const hash = (token) => createHash('sha256').update(token).digest('hex')
  apply(baseline.slice(0, 3))
  execute(`
    INSERT INTO guests VALUES ('${adaGuest}',1), ('${benGuest}',1);
    INSERT INTO guest_sessions VALUES
      ('${hash(adaToken)}','${adaGuest}',unixepoch(),unixepoch()+86400,unixepoch()+86400,NULL),
      ('${hash(benToken)}','${benGuest}',unixepoch(),unixepoch()+86400,unixepoch()+86400,NULL);
    INSERT INTO recovery_tokens (token_hash,guest_id,created_at,expires_at)
      VALUES ('${hash(legacyRecovery)}','${adaGuest}',unixepoch(),unixepoch()+86400);
    INSERT INTO rooms VALUES ('${closedRoom}','${adaGuest}','Archived allocation fixture',unixepoch()-100,NULL);
    INSERT INTO participants VALUES ('${closedOwner}','${closedRoom}','${adaGuest}','Ада','ада',1,1),
      ('${closedConsumer}','${closedRoom}','${benGuest}','Бен','бен',1,1);
    INSERT INTO expenses (id,room_id,description,amount,payer_id,consumer_ids,creator_id,last_actor_id,created_at,updated_at,revision)
      VALUES ('${unassigned}','${closedRoom}','Archived without a round',101,'${closedOwner}','["${closedConsumer}"]',
        '${closedOwner}','${closedOwner}',1,1,1);
    UPDATE rooms SET closed_at=unixepoch()-50 WHERE id='${closedRoom}';
  `)
  apply(baseline.slice(3, 5))
  execute(`
    INSERT INTO rooms VALUES ('${room}','${benGuest}','Rounding upgrade fixture',1,NULL);
    INSERT INTO participants VALUES
      ('${ada}','${room}','${adaGuest}','Ада','ада',1,1),
      ('${ben}','${room}','${benGuest}','Бен','бен',1,1),
      ('${cam}','${room}',NULL,'Кам','кам',1,NULL);
    INSERT INTO expenses (id,room_id,description,amount,payer_id,consumer_ids,creator_id,last_actor_id,created_at,updated_at,revision)
      VALUES ('${old}','${room}','Старий підрахунок',10000,'${ben}','${consumers}','${ben}','${ben}',1,1,1),
        ('${pending}','${room}','Стара відкрита витрата',101,'${ben}','${consumers}','${ben}','${ben}',1,1,1),
        ('${tombstone}','${room}','Видалена стара витрата',1,'${ben}','${consumers}','${ben}','${ben}',1,1,1);
    UPDATE expenses SET revision=2, deleted_at=2, updated_at=2 WHERE id='${tombstone}';
    INSERT INTO settlement_rounds (id,room_id,sequence,finalizer_participant_id,finalizer_guest_id,finalized_at,selection,balances)
      VALUES ('${round}','${room}',1,'${ben}','${benGuest}',2,
        '[{"expenseId":"${old}","expectedRevision":1}]',
        '[{"participantId":"${ada}","balance":-3334},{"participantId":"${ben}","balance":6667},{"participantId":"${cam}","balance":-3333}]');
    INSERT INTO payments (id,room_id,from_participant_id,to_participant_id,amount,actor_guest_id,idempotency_key,balance_version,created_at)
      VALUES ('${legacyCancelled}','${room}','${ada}','${ben}',3334,'${adaGuest}','${legacyKey}',1,3);
    UPDATE payments SET cancelled_at=4 WHERE id='${legacyCancelled}';
  `)
  const legacyHistory = () => execute(`
    SELECT * FROM payments WHERE id='${legacyCancelled}';
    SELECT * FROM payment_audit WHERE payment_id='${legacyCancelled}' ORDER BY action;
  `).map(({ results }) => results)
  const [[legacyPayment], legacyAudit] = legacyHistory()
  assert.equal(legacyPayment.cancelled_at, 4)
  assert.deepEqual(legacyAudit.map(({ action, occurred_at }) => [action, occurred_at]), [
    ['payment_cancelled', 4], ['payment_recorded', 3],
  ])
  const expectedLegacyHistory = [[{ ...legacyPayment, settlement_model: 'legacy_global' }], legacyAudit]
  apply(baseline.slice(5))
  assert.deepEqual(legacyHistory(), expectedLegacyHistory)
  execute(`
    INSERT INTO payments (id,room_id,from_participant_id,to_participant_id,amount,actor_guest_id,idempotency_key,balance_version,created_at,settlement_model)
      VALUES ('${cancelled}','${room}','${ada}','${ben}',3334,'${adaGuest}','cancelled-payment',4,5,'bilateral');
    UPDATE payments SET cancelled_at=6 WHERE id='${cancelled}';
    INSERT INTO payments (id,room_id,from_participant_id,to_participant_id,amount,actor_guest_id,idempotency_key,balance_version,created_at,settlement_model)
      VALUES ('${paid}','${room}','${ada}','${ben}',3334,'${adaGuest}','${proofKey}',6,7,'bilateral');
  `)
  const snapshot = () => execute(rows.map((table) => 'SELECT * FROM ' + table + (table === 'expense_participant_refs' ? ' ORDER BY 1,2,3' : ' ORDER BY 1')).join(';'))
    .map(({ results }) => results)
  const before = snapshot()
  apply(['0008_expense_allocation_policy.sql'])
  const [expenses, ...after] = snapshot()
  assert.equal(expenses.length, 4)
  assert.ok(expenses.every(({ allocation_policy }) => allocation_policy === 'legacy_id_v1'))
  assert.deepEqual(expenses.map((expense) => Object.fromEntries(
    Object.entries(expense).filter(([column]) => column !== 'allocation_policy'),
  )), before[0])
  assert.deepEqual(after, before.slice(1))
  assert.deepEqual(legacyHistory(), expectedLegacyHistory)
  const beforeAccess = execute('SELECT * FROM recovery_tokens')[0].results
  apply(['0009_profile_access.sql', '0010_profile_access_cooldown.sql', '0011_profile_access_modes.sql'])
  assert.deepEqual(execute('SELECT * FROM recovery_tokens')[0].results,
    beforeAccess.map((item) => ({ ...item, purpose: 'transfer', credential_id: null, issuer_hash: null, revoked_reason: null })))
  const beforeLifecycle = snapshot()
  apply(['0012_room_lifecycle.sql', '0013_settled_room_deletion.sql', '0014_remove_unused_profiles.sql', '0015_room_name_revision.sql'])
  assert.deepEqual(snapshot(), beforeLifecycle)
  assert.deepEqual(execute('SELECT DISTINCT name_revision FROM rooms')[0].results, [{ name_revision: 0 }])
  assert.deepEqual(execute('SELECT DISTINCT membership_state, membership_version, return_granted_by FROM participants')[0].results,
    [{ membership_state: 'active', membership_version: 0, return_granted_by: null }])
  // The legacy fixtures are retained by the cutover and still within the new lifetime.
  execute('UPDATE rooms SET created_at=unixepoch()-100 WHERE closed_at IS NULL')
  apply(['0016_room_capacity.sql', '0017_payment_pair_index.sql'])
  assert.deepEqual(execute('PRAGMA foreign_key_check')[0].results, [])
  execute(`
    INSERT INTO guests VALUES ('${interruptedOwner}',1);
    INSERT INTO rooms(id,organizer_guest_id,name,created_at)
      VALUES ('${interruptedRoom}','${interruptedOwner}','Interrupted expiry',unixepoch());
    INSERT INTO participants(id,room_id,guest_id,display_name,normalized_name,created_at,claimed_at)
      VALUES ('${interruptedProfile}','${interruptedRoom}','${interruptedOwner}','Test','test',1,1);
    UPDATE rooms SET created_at=unixepoch()-86401 WHERE id='${interruptedRoom}';
    INSERT INTO room_cleanup VALUES ('${interruptedRoom}','old-worker',unixepoch()+20,8);
  `)
  execute([50, 51, 100].map(count => legacyUsageSql(count, hash(String(count).padStart(43, 'C')))).join('\n'))
  const preserved = ['expenses', 'expense_participant_refs', 'settlement_rounds',
    'settlement_audit', 'room_lifecycle_audit'].map((table) => 'SELECT * FROM ' + table + (table === 'expense_participant_refs' ? ' ORDER BY 1,2,3' : ' ORDER BY 1')).join(';')
  const currentHistory = () => execute(preserved).map(({results}) => results)
  const paymentSnapshot = () => execute('SELECT * FROM payments ORDER BY id').map(({results}) => results)
  const beforeCalculator = currentHistory()
  const beforePayments = paymentSnapshot()
  assert.throws(() => apply(['0018_calculator_lifecycle.sql']), /calculator_cutover_requires_no_effective_payments/)
  assert.deepEqual(paymentSnapshot(), beforePayments)
  assert.deepEqual(currentHistory(), beforeCalculator)
  execute(`UPDATE payments SET cancelled_at=8 WHERE id='${paid}'`)
  apply(readdirSync(join(repository, 'migrations')).filter(name => name.endsWith('.sql') && name > '0018_calculator_lifecycle.sql').sort())
  const [oldExpenses,...oldHistory] = beforeCalculator
  assert.deepEqual(currentHistory(),[oldExpenses.map(expense=>({...expense,round_position:null,operation_id:null,operation_hash:null})),...oldHistory])
  assert.deepEqual(execute('SELECT * FROM room_cleanup')[0].results, [])
  assert.deepEqual(execute('PRAGMA foreign_key_check')[0].results, [])
  assert.deepEqual(execute("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('payments','payment_audit','payment_balance_versions')")[0].results, [])
  assert.match(apply([]), /No migrations to apply/)
  console.log('Populated calculator migration preserved draft and sealed history, and refused effective legacy payments before changing the schema.')
}

export async function testAllocationUpgrade({ expectResponse, expectError, send }) {
  const root = '/api/rooms/' + room
  const cookie = 'splitparty-dev=' + adaToken
  const read = async (path) => (await expectResponse(path, 200, { cookie })).json()
  for (const id of [room, closedRoom]) {
    const path = '/api/rooms/' + id + '/expenses'
    const full = (await read(path)).expenses
    const view = await read(path + '?include=active')
    assert.deepEqual(view.expenses, full.filter(item => item.settlementRoundId === null))
    assert.equal(view.finalizedCount, full.length - view.expenses.length)
  }
  const personal = await read(root + '/calculations')
  assert.equal(personal.pendingInvolvement, true)
  assert.equal(personal.participantId, ada)
  assert.deepEqual(personal.pairs.map(({peer, outgoing, incoming}) => [peer.id, outgoing, incoming]), [[ben,3334,0]])
  assert.equal(personal.pairs[0].contributions[0].allocationPolicy, 'legacy_id_v1')
  const historyPath = '/api/rooms/' + closedRoom + '/expenses?include=active&pairedHistory=1'
  const closedCold = await read(historyPath)
  const closedWarm = await read(historyPath + '&knownFinalized=0')
  assert.deepEqual([closedCold.rounds, closedCold.finalized, closedWarm.rounds, closedWarm.finalized], [[], [], null, null])
  assert.deepEqual(closedCold.expenses.map(item => item.id), [unassigned])
  assert.deepEqual(closedWarm.expenses, closedCold.expenses)
  const archived = await read('/api/rooms/' + closedRoom + '/calculations')
  assert.equal(archived.hasFinalized, false)
  assert.deepEqual(archived.pairs, [])
  const probe = async (action, room) => (await expectResponse('/__fixture', 200,
    {method:'POST',data:{action,room}})).json()
  assert.equal((await probe('calculator-graph',interruptedRoom)).rooms,1)
  assert.equal((await probe('capacity-cleanup','')).rooms,1)
  assert.ok(Object.values(await probe('calculator-graph',interruptedRoom)).every((count)=>count===0))
  assert.deepEqual(await read(root + '/calculations'), personal)
  for (const count of [50, 51, 100]) {
    const roomId = id(2000 + count)
    const path = '/api/rooms/' + roomId + '/expenses'
    const owner = { cookie: 'splitparty-dev=' + String(count).padStart(43, 'C') }
    const state = () => probe('settlement-state', roomId)
    const before = await state()
    const snapshot = await (await expectResponse(path + '?include=active&pairedHistory=1', 200, owner)).json()
    assert.equal(snapshot.expenses.length, count === 100 ? 99 : count)
    assert.equal(snapshot.finalizedCount, count === 100 ? 1 : 0)
    const all = [...snapshot.expenses, ...snapshot.finalized]
    assert.deepEqual(all.map(e => e.id).sort(), before.expenses.map(e => e.id))
    assert.equal(all.reduce((sum,e) => sum + e.amount, 0), count === 100 ? 10099 : 100 * count)
    assert.deepEqual(snapshot.expenseUsage, { additions:count, edits:count === 100 ? 101 : 0 })
    const input = { description:'Extra', amount:120, payerId:id(3000 + count), consumerIds:[id(4000 + count)] }
    await expectError(path, 409, count === 100 ? 'beta_finalized' : 'expense_limit_reached',
      { ...owner, method:'POST', data:input })
    if (count === 100) {
      await expectError(path + '/' + id(100002), 409, 'beta_edit_limit',
        { ...owner, method:'PATCH', data:{ ...input, expectedRevision:3 } })
    }
    assert.deepEqual(await state(), before)
    if (count === 100) {
      const rounds = '/api/rooms/' + roomId + '/settlements'
      const selection = snapshot.expenses.map(e => ({ expenseId:e.id, expectedRevision:e.revision }))
      await expectError(rounds, 409, 'settlement_selection_conflict',
        { ...owner, method:'POST', data:{ selection:selection.slice(1), confirmed:true } })
      assert.deepEqual(await state(), before)
      await expectResponse(rounds, 201, { ...owner, method:'POST', data:{ selection, confirmed:true } })
      const history = await (await expectResponse(path + '?include=active&pairedHistory=1', 200, owner)).json()
      assert.deepEqual(history.expenses, [])
      assert.equal(history.finalizedCount, 100)
      assert.deepEqual(history.rounds.map(r => r.expenseCount), [1, 99])
      assert.equal(history.finalized.reduce((sum,e) => sum + e.amount, 0), 10099)
      assert.deepEqual(history.expenseUsage, snapshot.expenseUsage)
    }
  }

  const rounds = root + '/settlements'
  const organizer = 'splitparty-dev=' + benToken
  const outsider = 'splitparty-dev=' + '50'.padStart(43, 'C')
  const state = () => probe('settlement-state', room)
  const before = await state()
  const listed = async () => (await read('/api/rooms')).rooms.find(item => item.id === room)
  assert.equal((await listed()).finalized, undefined)
  const issued = await (await expectResponse(root + '/profile-invitation', 201,
    { method:'POST', cookie, data:{ participantId:cam } })).json()
  const profileToken = new URL(issued.invitationUrl).hash.slice('#profile-'.length)
  const profilePreview = async () => (await expectResponse('/api/invitations/preview', 200,
    { method:'POST', cookie:outsider, data:{ profileToken } })).json()
  assert.equal((await profilePreview()).finalized, false)
  const original = await read(rounds + '/' + round)
  const selection = [{ expenseId:pending, expectedRevision:1 }]
  const confirm = { method:'POST', cookie:organizer, data:{ selection, confirmed:true } }
  const preview = await (await expectResponse(rounds + '/preview', 200, { method:'POST', cookie, data:{ selection } })).json()
  assert.deepEqual(preview.balances, [{ participantId:ada, balance:-34 }, { participantId:ben, balance:67 }, { participantId:cam, balance:-33 }])
  await expectError(rounds, 403, 'settlement_organizer_required', { ...confirm, cookie })
  await expectError(rounds, 404, 'room_not_found', { ...confirm, cookie:outsider })
  await expectError(rounds, 409, 'settlement_selection_conflict',
    { ...confirm, data:{ selection:[{ expenseId:pending, expectedRevision:2 }], confirmed:true } })
  await expectError(root + '/expenses/' + pending, 403, 'expense_creator_required',
    { method:'DELETE', cookie, data:{ expectedRevision:1 } })
  assert.deepEqual(await state(), before)

  const responses = await Promise.all([0,1].map(() => send(rounds, { ...confirm, headers:{ 'X-Test-Wave':'legacy-final' } })))
  assert.deepEqual(responses.map(r => r.status).sort(), [201,409])
  for (const response of responses) assert.equal(response.headers.get('X-Test-Arrivals'), '2')
  const after = await state()
  assert.equal((await listed()).finalized, true)
  assert.equal((await profilePreview()).finalized, true)
  assert.equal(after.rounds.length, 2)
  assert.equal(after.roundAudit.length, 2)
  assert.deepEqual(after.rounds[0], before.rounds[0])
  assert.deepEqual(after.roundAudit.find(row => row.round_id === round), before.roundAudit[0])
  assert.deepEqual(after.expenses, before.expenses.map(e => e.id === pending ?
    { ...e, settlement_round_id:after.rounds[1].id, round_position:0 } : e))
  assert.deepEqual(await read(rounds + '/' + round), original)
  assert.deepEqual((await read(rounds + '/' + after.rounds[1].id)).balances, preview.balances)
  await expectError(rounds, 409, 'settlement_selection_conflict', confirm)
  assert.deepEqual(await state(), after)
  const totals = await read(root + '/calculations')
  assert.equal(totals.pendingInvolvement, false)
  assert.deepEqual(totals.pairs.map(({peer,outgoing,incoming}) => [peer.id,outgoing,incoming]), [[ben,3368,0]])
  console.log('Legacy usage, write limits, organizer race and immutable financial history passed.')
  await expectError(root + '/payments', 410, 'financial_feature_retired', { cookie })
  await expectError(root + '/calculations', 409, 'financial_client_update_required',
    { cookie, headers: { [financialProtocolHeader]: 'expense-allocation-v2' } })
}
