import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { SQLInputValue } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { calculateRoundBalances, newAllocationPolicy } from '../../domain/settlement'
import { changeExpense, createExpense, readExpenseChange } from '../../worker/expense-store'
import { cleanupExpiredRooms } from '../../worker/room-cleanup'
import { addUnclaimed, changeMembership, claimProfile, createRoom, deleteRoom, invitationNameConflict, issueProfileInvite, joinAsNew,
  redeemProfileInvite, removeProfile, renameProfile, renameRoom, restoreMembership } from '../../worker/room-store'
import { finalizeRound } from '../../worker/settlement-store'
import { getRoomSync, roomSubscriberLimit, validateRoomSubscribers } from '../../worker/room-sync-store'

// Exercise the production SQL and complete migration chain. The adapter only
// provides D1's async statement/batch shape; SQLite performs constraints/triggers.
async function makeFixture(through = Infinity) {
  const sqlite = new DatabaseSync(':memory:')
  let now = 1_800_000_000
  sqlite.function('unixepoch', () => BigInt(now))
  sqlite.exec('PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON;')
  for (const name of readdirSync('migrations').filter(name => name.endsWith('.sql')).sort()) {
    if (Number(name.slice(0,4)) <= through) sqlite.exec(readFileSync('migrations/' + name, 'utf8'))
  }
  if (through < 38) {
    // The historical fixtures exercise room/expense schema backfills via today's
    // store. Provide only its credential-clock dependency for those fixtures.
    sqlite.exec('CREATE TABLE guest_retention_cutover (id INTEGER PRIMARY KEY, started_at INTEGER NOT NULL);' +
      'INSERT INTO guest_retention_cutover VALUES (1,unixepoch())')
  }
  class Statement {
    constructor(readonly sql: string, readonly values: SQLInputValue[] = []) {}
    bind(...values: SQLInputValue[]) { return new Statement(this.sql, values) }
    execute() {
      const results = sqlite.prepare(this.sql).all(...this.values)
      const changes = Number(sqlite.prepare('SELECT changes() AS n').get()?.n)
      return { results, success: true, meta: { changes } }
    }
    async first<T>() { return (this.execute().results[0] ?? null) as T | null }
    async all() { return this.execute() }
    async run() { return this.execute() }
  }
  const db = {
    prepare: (sql: string) => new Statement(sql),
    async batch(statements: Statement[]) {
      sqlite.exec('BEGIN')
      try {
        const results = statements.map(statement => statement.execute())
        sqlite.exec('COMMIT')
        return results
      } catch (error) {
        sqlite.exec('ROLLBACK')
        throw error
      }
    },
  } as unknown as D1Database
  const sessions = ['owner', 'member', 'later', 'outsider'].map((guestId, i) => {
    sqlite.prepare('INSERT INTO guests(id,created_at) VALUES (?,unixepoch())').run(guestId)
    const hash = String(i + 1).repeat(64)
    sqlite.prepare(`INSERT INTO guest_sessions(token_hash,guest_id,created_at,idle_expires_at,absolute_expires_at)
      VALUES (?,?,unixepoch(),unixepoch()+3600,unixepoch()+172800)`).run(hash, guestId)
    return { hash, guestId }
  })
  const [owner, memberSession, later, outsider] = sessions
  const invitation = { kind: 'token' as const, value: 'i'.repeat(43) }
  const room = through < 38 ? seedLegacyRoom() :
    await createRoom(db, owner, 'Gathering', { display: 'Owner', normalized: 'owner' }, invitation.value, 5)
  if (!room) throw new Error('Fixture room was not created')
  const member = await joinAsNew(db, invitation, memberSession, { display: 'Member', normalized: 'member' }, now)
  if (!member) throw new Error('Fixture member did not join')
  const revision = () => Number(sqlite.prepare('SELECT sync_revision AS n FROM rooms WHERE id=?').get(room.id)?.n)
  const roster = () => Number(sqlite.prepare('SELECT roster_version AS n FROM rooms WHERE id=?').get(room.id)?.n)
  const intent = () => ({ actorVersion: 0, rosterVersion: roster() })
  const input = { description: 'Food', amount: 12_300, payerId: room.participant_id,
    consumerIds: [room.participant_id, member.id].sort() }
  function seedLegacyRoom() {
    const id = crypto.randomUUID()
    sqlite.prepare("INSERT INTO rooms (id, organizer_guest_id, name, created_at) VALUES (?, ?, 'Gathering', unixepoch())").run(id, owner.guestId)
    const participant = seedLegacyPerson(id, owner.guestId, 'Owner')
    sqlite.prepare('INSERT INTO room_invitations (room_id, token) VALUES (?, ?)').run(id, invitation.value)
    return { id, participant_id: participant.id }
  }
  function seedLegacyPerson(room: string, guest: string, name: string) {
    const id = crypto.randomUUID()
    sqlite.prepare(`INSERT INTO participants (id, room_id, guest_id, display_name, normalized_name, created_at, claimed_at)
      VALUES (?, ?, ?, ?, ?, unixepoch(), unixepoch())`).run(id, room, guest, name, name.toLowerCase())
    return { id }
  }
  return { sqlite, db, room, owner, member, memberSession, later, outsider, invitation, input, revision, roster, intent,
    get now() { return now }, advance: (seconds: number) => { now += seconds } }
}

let fixture: Awaited<ReturnType<typeof makeFixture>>
beforeEach(async () => { fixture = await makeFixture() })
afterEach(() => { fixture?.sqlite.close() })

it('advances only committed expense changes, preserving no-op, stale-revision and rollback behavior', async () => {
  const f = fixture
  const before = f.revision()
  const expense = await createExpense(f.db, f.room.id, f.room.participant_id, f.input, f.owner, f.intent())
  expect(expense).not.toBeNull()
  expect(f.revision()).toBe(before + 1)
  const unchanged = await changeExpense(f.db, f.room.id, expense!.id, f.room.participant_id, 1,
    f.owner, f.intent(), f.input)
  expect(unchanged.changed?.id).toBe(expense!.id)
  expect(f.revision()).toBe(before + 1)
  const updated = await changeExpense(f.db, f.room.id, expense!.id, f.room.participant_id, 1,
    f.owner, f.intent(), { ...f.input, amount: 15_000 })
  expect(updated.changed?.revision).toBe(2)
  expect(f.revision()).toBe(before + 2)
  const stale = await changeExpense(f.db, f.room.id, expense!.id, f.room.participant_id, 1,
    f.owner, f.intent(), { ...f.input, amount: 16_000 })
  expect(stale.changed).toBeUndefined()
  expect(f.revision()).toBe(before + 2)
  await changeExpense(f.db, f.room.id, expense!.id, f.room.participant_id, 2, f.owner, f.intent())
  expect(f.revision()).toBe(before + 3)

  f.sqlite.exec('BEGIN')
  await createExpense(f.db, f.room.id, f.room.participant_id, f.input, f.owner, f.intent())
  expect(f.revision()).toBe(before + 4)
  f.sqlite.exec('ROLLBACK')
  expect(f.revision()).toBe(before + 3)
  expect(f.sqlite.prepare('SELECT count(*) AS n FROM expenses').get()?.n).toBe(1)
})

it('publishes one final revision for fifty expenses and still publishes a late profile claim', async () => {
  const f = fixture
  const free = await addUnclaimed(f.db, f.room.id, f.owner, { display: 'Later', normalized: 'later' }, f.now, 0)
  expect(free).not.toBeNull()
  const selection = []
  for (let i = 0; i < 50; i++) {
    const expense = await createExpense(f.db, f.room.id, f.room.participant_id, f.input, f.owner, f.intent())
    selection.push({ expenseId: expense!.id, expectedRevision: 1 })
  }
  const before = f.revision()
  await expect(createExpense(f.db, f.room.id, f.room.participant_id, f.input, f.owner, f.intent()))
    .rejects.toThrow('expense_limit_reached')
  expect(f.revision()).toBe(before)
  const balances = calculateRoundBalances(f.input.consumerIds,
    Array.from({ length: 50 }, () => ({ ...f.input, allocationPolicy: newAllocationPolicy })))
  const saved = await finalizeRound(f.db, f.room.id, f.owner, f.room.participant_id, selection, balances, f.intent())
  expect(saved.expense_count).toBe(50)
  expect(f.revision()).toBe(before + 1)
  expect(f.sqlite.prepare('SELECT count(*) AS n FROM expenses WHERE settlement_round_id IS NOT NULL').get()?.n).toBe(50)
  await expect(claimProfile(f.db, f.invitation, free!.id, f.later, f.now, f.roster())).resolves.toEqual({})
  const hash = 'a'.repeat(64)
  await expect(issueProfileInvite(f.db, f.room.id, free!.id, f.owner, hash)).resolves.toEqual({ id: free!.id })
  expect(f.revision()).toBe(before + 1)
  const claim = await redeemProfileInvite(f.db, hash, f.later, f.now)
  expect(claim?.id).toBe(free!.id)
  expect(f.revision()).toBe(before + 2)
  await expect(addUnclaimed(f.db, f.room.id, f.owner, { display: 'Blocked', normalized: 'blocked' }, f.now, 0))
    .rejects.toThrow('profile_creation_finalized')
  expect(f.revision()).toBe(before + 2)
})

it('closes the name-conflict offer when the room finalizes before its follow-up read', async () => {
  const f = fixture
  const free = await addUnclaimed(f.db, f.room.id, f.owner, { display: 'Reserved', normalized: 'reserved' }, f.now, 0)
  const conflict = () => invitationNameConflict(f.db, f.invitation, f.outsider, 'reserved')
  expect(await conflict()).toMatchObject({ display_name: 'Reserved', unclaimed_id: free!.id, visible: 1 })
  const expense = (await createExpense(f.db, f.room.id, f.room.participant_id, f.input, f.owner, f.intent()))!
  await finalizeRound(f.db, f.room.id, f.owner, f.room.participant_id, [{ expenseId: expense.id, expectedRevision: 1 }],
    calculateRoundBalances(f.input.consumerIds, [{ ...f.input, allocationPolicy: newAllocationPolicy }]), f.intent())
  expect(await conflict()).toEqual({ finalized: true })
})

it('tracks roster, return and room-name changes without changing existing rename semantics', async () => {
  const f = fixture
  let expected = f.revision()
  const free = await addUnclaimed(f.db, f.room.id, f.owner, { display: 'Free', normalized: 'free' }, f.now, 0)
  expect(f.revision()).toBe(++expected)
  await renameProfile(f.db, f.room.id, free!.id, f.owner, f.intent(), { display: 'Renamed', normalized: 'renamed' })
  expect(f.revision()).toBe(++expected)
  await removeProfile(f.db, f.room.id, free!.id, f.owner, f.intent())
  expect(f.revision()).toBe(++expected)
  await renameRoom(f.db, f.room.id, f.owner, 'Gathering', 0, 0)
  expect(f.revision()).toBe(++expected) // Existing rename advances name_revision even with identical text.
  await changeMembership(f.db, f.room.id, f.memberSession, 'leave', 0, f.roster(), null, 0)
  expect(f.revision()).toBe(++expected)
  expect(await validateRoomSubscribers(f.db, f.room.id, [f.memberSession])).toEqual([])
  await restoreMembership(f.db, f.invitation, f.memberSession, 1, f.roster())
  expect(f.revision()).toBe(expected + 1)
  expect(await validateRoomSubscribers(f.db, f.room.id, [f.memberSession])).toHaveLength(1)
})

it('invalidates deletion once despite grant revocation and ignores physical cleanup', async () => {
  const f = fixture
  await changeMembership(f.db, f.room.id, f.owner, 'kick', 0, f.roster(), f.member.id, 0)
  await changeMembership(f.db, f.room.id, f.owner, 'grant', 0, f.roster(), f.member.id, 1)
  const before = f.revision()
  expect(await deleteRoom(f.db, f.room.id, f.owner, f.now)).not.toBeNull()
  expect(f.revision()).toBe(before + 1)
  expect(await getRoomSync(f.db, f.room.id)).toBeNull()
  expect(await validateRoomSubscribers(f.db, f.room.id, [f.owner, f.memberSession])).toEqual([])
  const cleanup = await cleanupExpiredRooms(f.db, f.room.id)
  expect(cleanup.rooms).toBe(1)
  expect(await getRoomSync(f.db, f.room.id)).toBeNull()
  expect(f.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([])
})

it('checks current session, identity, membership and expiry without renewing any deadline', async () => {
  const f = fixture
  const other = await createRoom(f.db, f.outsider, 'Elsewhere', { display: 'Outside', normalized: 'outside' }, 'z'.repeat(43), 5)
  expect(other).not.toBeNull()
  const sessions = () => f.sqlite.prepare('SELECT * FROM guest_sessions ORDER BY token_hash').all()
  const originalSessions = sessions()
  const writes = () => f.sqlite.prepare('SELECT total_changes() AS n').get()?.n
  const beforeWrites = writes()
  const state = await getRoomSync(f.db, f.room.id)
  expect(state).toEqual({ revision: f.revision(), expiresAt: f.now + 86_400 })
  const valid = await validateRoomSubscribers(f.db, f.room.id,
    [f.owner, f.owner, f.memberSession, f.outsider, { hash: f.owner.hash, guestId: f.memberSession.guestId }])
  expect(valid.map(entry => entry.guestId).sort()).toEqual(['member', 'owner'])
  expect(valid.every(entry => entry.expiresAt === f.now + 3600)).toBe(true)
  expect(await validateRoomSubscribers(f.db, other!.id, [f.owner, f.memberSession, f.outsider])).toEqual([
    { ...f.outsider, expiresAt: f.now + 3600 },
  ])
  const fullBatch = [f.owner, f.memberSession,
    ...Array.from({ length: roomSubscriberLimit - 2 }, (_, index) => ({ hash: String(index).padStart(64, 'x'), guestId: 'absent' }))]
  expect(await validateRoomSubscribers(f.db, f.room.id, fullBatch)).toHaveLength(2)
  expect(await validateRoomSubscribers(f.db, 'absent-room', [f.owner])).toEqual([])
  expect(await validateRoomSubscribers(f.db, f.room.id, [])).toEqual([])
  expect(sessions()).toEqual(originalSessions)
  expect(writes()).toBe(beforeWrites)
  await expect(validateRoomSubscribers(f.db, f.room.id, Array.from({ length: roomSubscriberLimit + 1 }, () => f.owner)))
    .rejects.toThrow('Room subscriber limit exceeded')
  f.sqlite.prepare('UPDATE guest_sessions SET revoked_at=unixepoch() WHERE token_hash=?').run(f.memberSession.hash)
  expect(await getRoomSync(f.db, f.room.id)).toEqual(state)
  expect(await validateRoomSubscribers(f.db, f.room.id, [f.owner, f.memberSession])).toEqual([
    { ...f.owner, expiresAt: f.now + 3600 },
  ])
  f.advance(3600)
  expect(await validateRoomSubscribers(f.db, f.room.id, [f.owner])).toEqual([])
  expect(await getRoomSync(f.db, f.room.id)).not.toBeNull()
  f.advance(86_400 - 3600)
  expect(await getRoomSync(f.db, f.room.id)).toBeNull()
})

it('backfills a retained edited and deleted expense on upgrade', async () => {
  const f = await makeFixture(34)
  try {
    const item = (await createExpense(f.db,f.room.id,f.room.participant_id,f.input,f.owner,f.intent()))!
    await changeExpense(f.db,f.room.id,item.id,f.room.participant_id,1,f.owner,f.intent(),{...f.input,amount:15000})
    await changeExpense(f.db,f.room.id,item.id,f.room.participant_id,2,f.owner,f.intent())
    const previous = f.revision()
    f.sqlite.exec(readFileSync('migrations/0035_room_expense_sync.sql','utf8'))
    expect(f.revision()).toBe(previous)
    expect(await readExpenseChange(f.db,f.room.id,f.owner,previous)).toMatchObject({
      change:null,expenseUsage:{additions:1,edits:1} })
    expect(await readExpenseChange(f.db,f.room.id,f.owner,previous-1)).toBeNull()
  } finally { f.sqlite.close() }
})

it('keeps existing room expenses in UAH and rejects changing the room currency', async () => {
  const f = await makeFixture(37)
  try {
    const expense = await createExpense(f.db, f.room.id, f.room.participant_id, f.input, f.owner, f.intent())
    expect(expense?.amount).toBe(f.input.amount)
    f.sqlite.exec(readFileSync('migrations/0038_room_currency.sql', 'utf8'))
    expect(f.sqlite.prepare('SELECT currency FROM rooms WHERE id=?').get(f.room.id)).toMatchObject({ currency: 'UAH' })
    expect(() => f.sqlite.prepare("UPDATE rooms SET currency='EUR' WHERE id=?").run(f.room.id)).toThrow(/room_currency_immutable/)
    expect(f.sqlite.prepare('SELECT amount FROM expenses WHERE id=?').get(expense!.id)).toMatchObject({ amount: f.input.amount })
  } finally { f.sqlite.close() }
})

it('restricts single-step expense reuse to the authorized current viewer and a complete roster', async () => {
  const f = fixture, base = f.revision()
  const read = (rev:number) => readExpenseChange(f.db,f.room.id,f.memberSession,rev)
  const item = (await createExpense(f.db,f.room.id,f.room.participant_id,f.input,f.owner,f.intent()))!
  expect(await read(base)).toMatchObject({ viewer:f.member.id, change:{id:item.id}, expenseUsage:{additions:1,edits:0} })
  expect(await read(base-1)).toBeNull()
  expect(await readExpenseChange(f.db,f.room.id,f.outsider,base)).toBeNull()
  await changeExpense(f.db,f.room.id,item.id,f.room.participant_id,1,f.owner,f.intent())
  expect(await read(base+1)).toMatchObject({change:{id:item.id,deletedAt:f.now},expenseUsage:{additions:1,edits:0}})
  await addUnclaimed(f.db,f.room.id,f.owner,{display:'Reserved',normalized:'reserved'},f.now,0)
  const start = f.revision()
  await createExpense(f.db,f.room.id,f.room.participant_id,f.input,f.owner,f.intent())
  expect(await read(start)).toBeNull()
  f.advance(86400)
  expect(await read(f.revision())).toBeNull()
})

it('reuses one expense revision only when every cached free-profile permission still agrees', async () => {
  const f = fixture
  const free = []
  for (const name of ['A', 'B']) {
    const profile = await addUnclaimed(f.db, f.room.id, f.owner, {display:name, normalized:name.toLowerCase()}, f.now, 0)
    free.push(profile!.id)
  }
  free.sort()
  const read = (base: number, flags?: string) => readExpenseChange(f.db, f.room.id, f.memberSession, base, flags)
  const base = f.revision()
  const input = {...f.input, consumerIds:[...f.input.consumerIds, free[0]].sort()}
  const item = (await createExpense(f.db, f.room.id, f.room.participant_id, input, f.owner, f.intent()))!
  expect(await read(base,'11')).toBeNull()
  expect(await read(base,'1')).toBeNull()
  expect(await read(base)).toBeNull()
  expect(await read(base,'01')).toMatchObject({change:{id:item.id}})
  expect(await read(base,'10')).toBeNull()
  expect(await readExpenseChange(f.db,f.room.id,f.outsider,base,'01')).toBeNull()
  await changeExpense(f.db,f.room.id,item.id,f.room.participant_id,1,f.owner,f.intent(),{...input,amount:18300})
  expect(await read(base+1,'01')).toMatchObject({change:{id:item.id,amount:18300}})
  expect(await read(base,'01')).toBeNull()
  await changeExpense(f.db,f.room.id,item.id,f.room.participant_id,2,f.owner,f.intent())
  expect(await read(base+2,'01')).toBeNull()
  expect(await read(base+2,'11')).toMatchObject({change:{id:item.id,deletedAt:f.now}})
  f.advance(86400)
  expect(await read(base+2,'11')).toBeNull()
})
