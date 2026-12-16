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

export async function testAllocationUpgrade({ expectResponse, expectError }) {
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
  await expectError(root + '/payments', 410, 'financial_feature_retired', { cookie })
  await expectError(root + '/calculations', 409, 'financial_client_update_required',
    { cookie, headers: { [financialProtocolHeader]: 'expense-allocation-v2' } })
}
