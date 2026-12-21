import { memberInvitation } from '../../worker/rooms/invitations.store'
import { authenticatedSession } from '../../worker/identity/session-auth'
import { hashSecret } from '../../worker/http/http-security'
import worker from '../../worker/index'
import { readFileSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import type { SQLInputValue } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { calculateRoundBalances, newAllocationPolicy } from '../../domain/settlement'
import { activeExpenseSnapshot } from '../../worker/expenses/active-expense-snapshot'
import { changeExpense, readExpenseChange } from '../../worker/expenses/expense-store'
import { createExpense } from '../../worker/expenses/create-expense.store'
import { cleanupExpiredRooms } from '../../worker/cleanup/room-cleanup'
import { claimProfile, invitationNameConflict, joinAsNew } from '../../worker/rooms/join-room.store'
import type { Session } from '../../worker/rooms/room-store'
import { addUnclaimed, changeMembership } from '../../worker/rooms/membership.store'
import { issueProfileInvite, redeemProfileInvite } from '../../worker/rooms/profile-invitation.store'
import { removeProfile, renameProfile, renameRoom } from '../../worker/rooms/room-edits.store'
import { restoreMembership } from '../../worker/rooms/room-return.store'
import { beginRoomDeletion } from '../../worker/rooms/delete-room.store'
import { handleCreateRoom } from '../../worker/rooms/create-room.http'
import { createRoom } from '../../worker/rooms/create-room.store'
import type { CreateRoomInput } from '../../worker/rooms/create-room.store'
import { finalizeRound } from '../../worker/settlements/settlement-store'
import type { NotificationContext } from '../../worker/realtime/room-sync-http'
import { getRoomSync, roomSubscriberLimit, validateRoomSubscribers } from '../../worker/realtime/room-sync-store'

// Exercise the production SQL and complete migration chain. The adapter only
// provides D1's async statement/batch shape; SQLite performs constraints/triggers.
async function makeFixture(through = Infinity) {
  const sqlite = new DatabaseSync(':memory:')
  let now = Math.floor(Date.now() / 1000)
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
  const hooks: {
    beforeFirst?: (sql: string) => Promise<void>
    afterFirst?: (sql: string) => void
  } = {}
  const executedSql: string[] = []
  class Statement {
    constructor(readonly sql: string, readonly values: SQLInputValue[] = []) {}
    bind(...values: SQLInputValue[]) { return new Statement(this.sql, values) }
    execute() {
      executedSql.push(this.sql)
      const results = sqlite.prepare(this.sql).all(...this.values)
      const changes = Number(sqlite.prepare('SELECT changes() AS n').get()?.n)
      return { results, success: true, meta: { changes } }
    }
    async first<T>() {
      await hooks.beforeFirst?.(this.sql)
      const row = this.execute().results[0] ?? null
      hooks.afterFirst?.(this.sql)
      return row as T | null
    }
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
  function seedSession(guestId: string, hash: string) {
    sqlite.prepare('INSERT INTO guests(id,created_at) VALUES (?,unixepoch())').run(guestId)
    sqlite.prepare(`INSERT INTO guest_sessions(token_hash,guest_id,created_at,idle_expires_at,absolute_expires_at)
      VALUES (?,?,unixepoch(),unixepoch()+3600,unixepoch()+172800)`).run(hash, guestId)
    return { hash, guestId }
  }
  const owner = seedSession(crypto.randomUUID(), await hashSecret('s'.repeat(43)))
  const memberSession = seedSession('member', '2'.repeat(64))
  const later = seedSession(crypto.randomUUID(), await hashSecret('t'.repeat(43)))
  const outsider = seedSession('outsider', '4'.repeat(64))
  const invitation = { kind: 'token' as const, value: 'i'.repeat(43) }
  const room = through < 38 ? seedLegacyRoom() : await seedRoom({
    session: owner, name: 'Gathering', profile: { display: 'Owner', normalized: 'owner' },
    token: invitation.value, dailyLimit: 5,
  })
  const member = await joinAsNew(db, invitation, memberSession, { display: 'Member', normalized: 'member' }, now)
  if (!member) throw new Error('Fixture member did not join')
  const revision = () => Number(sqlite.prepare('SELECT sync_revision AS n FROM rooms WHERE id=?').get(room.id)?.n)
  const roster = () => Number(sqlite.prepare('SELECT roster_version AS n FROM rooms WHERE id=?').get(room.id)?.n)
  const intent = () => ({ actorVersion: 0, rosterVersion: roster() })
  const input = { description: 'Food', amount: 12_300, payerId: room.participant_id,
    consumerIds: [room.participant_id, member.participantId].sort() }
  async function seedRoom(fields: CreateRoomInput) {
    const result = await createRoom(db, fields)
    if (result.kind !== 'created') throw new Error(`Fixture room failed: ${result.kind}`)
    return result.room
  }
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
  function ownerExpenseScope() {
    return { room: room.id, actor: room.participant_id, session: owner, intent: intent() }
  }
  async function addExpense(fields = input) {
    const result = await createExpense(db, {
      ...ownerExpenseScope(), input: fields, operationId: crypto.randomUUID(), operationHash: 'a'.repeat(64),
    })
    if (result.kind !== 'created') throw new Error(`Fixture expense failed: ${result.kind}`)
    return result.expense
  }
  // Named-column insert from the previous Worker, also used to seed historical schemas.
  function legacyExpense() {
    const id = crypto.randomUUID()
    sqlite.prepare(`INSERT INTO expenses (id,room_id,description,amount,payer_id,consumer_ids,creator_id,last_actor_id,
      created_at,updated_at,revision,allocation_policy) VALUES (?,?,?,?,?,?,?,?,unixepoch(),unixepoch(),1,?)`)
      .run(id, room.id, input.description, input.amount, input.payerId, JSON.stringify(input.consumerIds),
        room.participant_id, room.participant_id, newAllocationPolicy)
    return { id, amount: input.amount }
  }
  // Record only the statements attempted by the scenario, excluding fixture setup.
  executedSql.length = 0
  return {
    hooks, executedSql, seedRoom, ownerExpenseScope, addExpense, legacyExpense, sqlite, db, room, owner, member, memberSession,
    later, outsider, invitation, input, revision, roster, intent,
    get now() { return now },
    advance: (seconds: number) => { now += seconds },
  }
}

let fixture: Awaited<ReturnType<typeof makeFixture>>
beforeEach(async () => { fixture = await makeFixture() })
afterEach(() => { fixture?.sqlite.close() })

it('returns the same persisted code to competing readers of a legacy invitation', async () => {
  const { db, sqlite, room, owner, memberSession, invitation, executedSql } = fixture
  sqlite.prepare('DELETE FROM room_invitations WHERE room_id = ?').run(room.id)
  sqlite.prepare('INSERT INTO room_invitations (room_id, token) VALUES (?, ?)').run(room.id, invitation.value)
  const [first, second] = await Promise.all([
    memberInvitation(db, room.id, owner),
    memberInvitation(db, room.id, memberSession),
  ])
  const stored = sqlite.prepare('SELECT token, join_code FROM room_invitations WHERE room_id = ?').get(room.id)
  expect(stored).toEqual({ token: invitation.value, join_code: expect.stringMatching(/^[A-Z0-9]{8}$/) })
  expect(first).toEqual(stored)
  expect(second).toEqual(stored)
  expect(executedSql.filter(sql => sql.includes('UPDATE room_invitations'))).toHaveLength(2)
})

it('uses the successor hash for admission but keeps passive reads on the predecessor', async () => {
  const { db, owner, sqlite, executedSql } = fixture
  sqlite.prepare('UPDATE guest_sessions SET absolute_expires_at = idle_expires_at WHERE token_hash = ?').run(owner.hash)
  const url = new URL('https://example.test/api/rooms')
  const headers = { Cookie: '__Host-splitparty=' + 's'.repeat(43), 'X-Expected-Guest-Id': owner.guestId }
  const env = { DB: db }
  const read = new Request(url, { headers })
  expect(await authenticatedSession(read, url, env)).toEqual(owner)
  expect(executedSql).toHaveLength(1)

  const admission = new Request(url, { method: 'POST', headers })
  const publish = vi.fn<(cookie: string) => void>()
  const successor = await authenticatedSession(admission, url, env, { renew: true, rotatedCookie: publish })
  expect(publish).toHaveBeenCalledTimes(1)
  const cookie = publish.mock.calls[0][0].split(';')[0]
  const secret = cookie.slice('__Host-splitparty='.length)
  expect(successor).toEqual({ guestId: owner.guestId, hash: await hashSecret(secret) })
  expect(successor?.hash).not.toBe(owner.hash)
  expect(executedSql).toHaveLength(5)
  expect(await authenticatedSession(read, url, env)).toEqual(owner)
  expect(executedSql).toHaveLength(6)
})

function requestRoom(session: Session, dailyLimit: number) {
  return handleCreateRoom({
    db: fixture.db,
    session,
    url: new URL('https://example.test/api/rooms'),
    data: { name: 'Another room', displayName: 'Owner' },
    dailyLimit,
  })
}

const roomInsert = expect.stringMatching(/^INSERT INTO rooms\b/)
const creationStatements = [
  roomInsert,
  expect.stringMatching(/^INSERT INTO participants\b/),
  expect.stringMatching(/^INSERT INTO room_invitations\b/),
]

it('returns the committed receipt using only the three creation writes', async () => {
  const response = await requestRoom(fixture.outsider, 5)
  expect(fixture.executedSql).toEqual(creationStatements)
  expect(response.status).toBe(201)
  expect(await response.json()).toMatchObject({
    room: { name: 'Another room', currency: 'UAH', createdAt: fixture.now, isOrganizer: true },
  })
})

it.each(['trigger', 'legacy unique index'])('returns 409 directly for an active owner via the %s', async guard => {
  const { sqlite, owner } = fixture
  sqlite.prepare('DELETE FROM room_creator_cooldowns WHERE guest_id=?').run(owner.guestId)
  if (guard === 'legacy unique index') {
    sqlite.exec(`DROP TRIGGER active_owned_room_limit;
      CREATE UNIQUE INDEX one_active_created_room ON rooms (organizer_guest_id)
      WHERE closed_at IS NULL AND deleted_at IS NULL`)
  }

  const response = await requestRoom(owner, 5)
  expect(fixture.executedSql).toEqual([roomInsert])
  expect(response.status).toBe(409)
  expect(await response.json()).toEqual({ error: { code: 'active_room_exists' } })
})

it('propagates an unknown invitation failure to the room error boundary without rereading', async () => {
  fixture.sqlite.exec(`CREATE TRIGGER fail_invitation BEFORE INSERT ON room_invitations
    BEGIN SELECT RAISE(ABORT, 'fixture invitation failure'); END`)
  await expect(requestRoom(fixture.outsider, 5)).rejects.toThrow('fixture invitation failure')
  expect(fixture.executedSql).toEqual(creationStatements)
})

// The fixture owner just created the only room. A limit of one also exhausts shared capacity.
it('keeps the personal 429 if the cooldown ends before the allowance read', async () => {
  const { hooks, sqlite, owner } = fixture
  hooks.beforeFirst = async () => {
    sqlite.prepare('UPDATE room_creator_cooldowns SET expires_at=unixepoch() WHERE guest_id=?').run(owner.guestId)
  }
  const response = await requestRoom(owner, 5)
  expect(fixture.executedSql).toEqual([roomInsert, expect.stringContaining('room_creator_cooldowns')])
  expect(response.status).toBe(429)
  expect(await response.json()).toEqual({ error: { code: 'room_day_used' } })
  expect(response.headers.get('Retry-After')).toBe('0')
})

it('keeps the shared 429 if capacity resets after the session recheck', async () => {
  const { hooks, sqlite } = fixture
  hooks.beforeFirst = async sql => {
    if (sql.includes('room_creation_days')) sqlite.exec('DELETE FROM room_creation_days')
  }
  const response = await requestRoom(fixture.owner, 1)
  expect(fixture.executedSql).toEqual([
    ...creationStatements, expect.stringContaining('guest_sessions'), expect.stringContaining('room_creation_days'),
  ])
  expect(response.status).toBe(429)
  expect(await response.json()).toEqual({ error: { code: 'room_creation_budget' } })
  expect(response.headers.get('Retry-After')).toBe('0')
})

it('returns 401 without reading shared capacity if the session expired before the insert', async () => {
  fixture.advance(3600)
  const response = await requestRoom(fixture.outsider, 5)
  expect(fixture.executedSql).toEqual([...creationStatements, expect.stringContaining('guest_sessions')])
  expect(fixture.sqlite.prepare('SELECT id FROM rooms').all()).toEqual([{ id: fixture.room.id }])
  expect(response.status).toBe(401)
  expect(await response.json()).toEqual({ error: { code: 'session_required' } })
})

it('returns 401 if the guest loses access between a cooldown rejection and the allowance read', async () => {
  fixture.hooks.beforeFirst = async () => { fixture.advance(3600) }
  const response = await requestRoom(fixture.owner, 5)
  expect(fixture.executedSql).toEqual([roomInsert, expect.stringContaining('room_creator_cooldowns')])
  expect(response.status).toBe(401)
  expect(await response.json()).toEqual({ error: { code: 'session_required' } })
})

it('advances only committed expense changes, preserving no-op, stale-revision and rollback behavior', async () => {
  const f = fixture
  const before = f.revision()
  const expense = await f.addExpense()
  expect(f.revision()).toBe(before + 1)
  const unchanged = await changeExpense(f.db, {
    ...f.ownerExpenseScope(), expenseId: expense.id, expectedRevision: 1,
    kind: 'edit', input: f.input,
  })
  expect(unchanged).toMatchObject({ kind: 'unchanged', expense: { id: expense.id, revision: 1 } })
  expect(f.revision()).toBe(before + 1)
  const updated = await changeExpense(f.db, {
    ...f.ownerExpenseScope(), expenseId: expense.id, expectedRevision: 1,
    kind: 'edit', input: { ...f.input, amount: 15_000 },
  })
  expect(updated).toMatchObject({ kind: 'applied', expense: { id: expense.id, revision: 2 } })
  expect(f.revision()).toBe(before + 2)
  const stale = await changeExpense(f.db, {
    ...f.ownerExpenseScope(), expenseId: expense.id, expectedRevision: 1,
    kind: 'edit', input: { ...f.input, amount: 16_000 },
  })
  expect(stale).toMatchObject({ kind: 'rejected', current: { id: expense.id, revision: 2 } })
  expect(f.revision()).toBe(before + 2)
  await changeExpense(f.db, {
    ...f.ownerExpenseScope(), expenseId: expense.id, expectedRevision: 2, kind: 'delete',
  })
  expect(f.revision()).toBe(before + 3)

  f.sqlite.exec('BEGIN')
  await f.addExpense()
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
    const expense = await f.addExpense()
    selection.push({ expenseId: expense.id, expectedRevision: 1 })
  }
  const before = f.revision()
  await expect(f.addExpense())
    .rejects.toThrow('expense_limit_reached')
  expect(f.revision()).toBe(before)
  const balances = calculateRoundBalances(f.input.consumerIds,
    Array.from({ length: 50 }, () => ({ ...f.input, allocationPolicy: newAllocationPolicy })))
  const saved = await finalizeRound(f.db, { ...f.ownerExpenseScope(), selection, balances })
  expect(saved.expense_count).toBe(50)
  expect(f.revision()).toBe(before + 1)
  expect(f.sqlite.prepare('SELECT count(*) AS n FROM expenses WHERE settlement_round_id IS NOT NULL').get()?.n).toBe(50)
  await expect(claimProfile({
    db: f.db, credential: f.invitation, participantId: free!.id, session: f.later, now: f.now, rosterVersion: f.roster(),
  })).resolves.toBeNull()
  const hash = 'a'.repeat(64)
  await expect(issueProfileInvite(f.db, f.room.id, free!.id, f.owner, hash)).resolves.toEqual({ id: free!.id })
  expect(f.revision()).toBe(before + 1)
  const claim = await redeemProfileInvite(f.db, hash, f.later, f.now)
  expect(claim).toEqual({ roomId: f.room.id, participantId: free!.id })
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
  const expense = await f.addExpense()
  await finalizeRound(f.db, {
    ...f.ownerExpenseScope(), selection: [{ expenseId: expense.id, expectedRevision: 1 }],
    balances: calculateRoundBalances(f.input.consumerIds, [{ ...f.input, allocationPolicy: newAllocationPolicy }]),
  })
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
  await changeMembership(f.db, f.room.id, f.memberSession, { action: 'leave', ...f.intent() })
  expect(f.revision()).toBe(++expected)
  expect(await validateRoomSubscribers(f.db, f.room.id, [f.memberSession])).toEqual([])
  await restoreMembership(f.db, f.invitation, f.memberSession, 1, f.roster())
  expect(f.revision()).toBe(expected + 1)
  expect(await validateRoomSubscribers(f.db, f.room.id, [f.memberSession])).toHaveLength(1)
})

function notificationFixture() {
  const idFromName = vi.fn(() => 'room-object')
  const notify = vi.fn<(request: Request) => Promise<Response>>().mockResolvedValue(new Response(null, { status: 204 }))
  const get = vi.fn(() => ({ fetch: notify }))
  const roomSync = { idFromName, get } as unknown as DurableObjectNamespace
  return { roomSync, idFromName, get, notify }
}

function postAsGuest(path: string, body: object, roomSync: DurableObjectNamespace,
  guest = { guestId: fixture.owner.guestId, secret: 's'.repeat(43) }) {
  const url = new URL(path, 'https://example.test')
  const headers = {
    Origin: url.origin,
    Cookie: '__Host-splitparty=' + guest.secret,
    'X-Expected-Guest-Id': guest.guestId,
    'Content-Type': 'application/json',
  }
  const request = new Request(url, { method: 'POST', headers, body: JSON.stringify(body) })
  return worker.fetch(request, { DB: fixture.db, ROOM_SYNC: roomSync })
}

it.each(['new', 'claim'] as const)('notifies once for a %s join and stays silent on replay', async kind => {
  const { db, room, owner, later, now, invitation, roster } = fixture
  const { roomSync, idFromName, notify } = notificationFixture()
  const free = await addUnclaimed(db, room.id, owner, { display: 'Reserved', normalized: 'reserved' }, now, 0)
  if (!('join_code' in room)) throw new Error('Expected a room with a join code')
  const body = kind === 'new'
    ? { token: invitation.value, displayName: 'Later' }
    : { code: room.join_code, participantId: free!.id, rosterVersion: roster() }
  const join = () => postAsGuest('/api/invitations/join', body, roomSync, {
    guestId: later.guestId, secret: 't'.repeat(43),
  })

  const accepted = await join()
  expect(accepted.status).toBe(kind === 'new' ? 201 : 200)
  expect(await accepted.json()).toEqual({
    roomId: room.id, participantId: kind === 'new' ? expect.any(String) : free!.id,
  })
  expect(notify).toHaveBeenCalledTimes(1)
  const replay = await join()
  expect(replay.status).toBe(409)
  expect(await replay.json()).toEqual({ error: { code: kind === 'new' ? 'already_joined' : 'profile_unavailable' } })
  expect(idFromName).toHaveBeenCalledExactlyOnceWith(room.id)
  expect(notify).toHaveBeenCalledTimes(1)
})

it('checks existing membership before exposing a visible name conflict on overlapping join failures', async () => {
  const { roomSync, notify } = notificationFixture()
  const { seedRoom, outsider, hooks, executedSql } = fixture
  const token = 'z'.repeat(43)
  await seedRoom({
    session: outsider, name: 'Elsewhere', profile: { display: 'Outside', normalized: 'outside' },
    token, dailyLimit: 5,
  })
  hooks.beforeFirst = async sql => {
    if (sql.includes('INSERT INTO participants')) {
      throw new Error('roster_full UNIQUE constraint failed: participants.room_id, participants.normalized_name')
    }
  }
  const response = await postAsGuest('/api/invitations/join', { token, displayName: 'Outside' }, roomSync)
  expect(response.status).toBe(409)
  expect(await response.json()).toEqual({ error: { code: 'name_taken', profile: { claimed: true, displayName: 'Outside' } } })
  expect(executedSql.slice(-2)).toEqual([
    expect.stringContaining('SELECT 1 FROM participants WHERE room_id='),
    expect.stringContaining('AS unclaimed_id'),
  ])
  expect(notify).not.toHaveBeenCalled()
})

function editRoom(action: string, body: object, roomSync: DurableObjectNamespace) {
  return postAsGuest('/api/rooms/' + fixture.room.id + '/' + action, body, roomSync)
}

it.each(['roomId', 'token', 'code'] as const)('restores once through %s and charges only valid code requests', async kind => {
  const { db, room, later, invitation, now, intent, roster, executedSql } = fixture
  const { roomSync, idFromName, notify } = notificationFixture()
  const joined = await joinAsNew(db, invitation, later, { display: 'Later', normalized: 'later' }, now)
  await changeMembership(db, room.id, later, { action: 'leave', ...intent() })

  if (!('join_code' in room)) throw new Error('Expected a room with a join code')
  const targets = { roomId: room.id, token: invitation.value, code: room.join_code }
  const body = { [kind]: targets[kind], membershipVersion: 1, rosterVersion: roster() }
  const restore = (data: object) => postAsGuest('/api/invitations/restore', data, roomSync, {
    guestId: later.guestId, secret: 't'.repeat(43),
  })
  const quotaWrites = () => executedSql.filter(sql => sql.includes('INSERT INTO room_code_rate_limits')).length
  expect((await restore({ ...body, membershipVersion: -1 })).status).toBe(400)
  expect(quotaWrites()).toBe(0)
  expect(notify).not.toHaveBeenCalled()

  const restored = await restore(body)
  expect(restored.status).toBe(200)
  expect(await restored.json()).toEqual({ roomId: room.id, participantId: joined!.participantId })
  expect(quotaWrites()).toBe(kind === 'code' ? 2 : 0)
  expect(notify).toHaveBeenCalledTimes(1)

  const replay = await restore(body)
  expect(replay.status).toBe(409)
  expect(await replay.json()).toEqual({ error: { code: 'membership_changed' } })
  expect(quotaWrites()).toBe(kind === 'code' ? 4 : 0)
  expect(idFromName).toHaveBeenCalledExactlyOnceWith(room.id)
  expect(notify).toHaveBeenCalledTimes(1)
})

async function liveProfileInvite() {
  const { db, room, owner, now, input, addExpense, ownerExpenseScope, later } = fixture
  const { roomSync, idFromName, notify } = notificationFixture()
  const free = await addUnclaimed(db, room.id, owner, { display: 'Reserved', normalized: 'reserved' }, now, 0)
  const expense = await addExpense()
  await finalizeRound(db, {
    ...ownerExpenseScope(), selection: [{ expenseId: expense.id, expectedRevision: 1 }],
    balances: calculateRoundBalances(input.consumerIds, [{ ...input, allocationPolicy: newAllocationPolicy }]),
  })

  const issued = await editRoom('profile-invitation', { participantId: free!.id }, roomSync)
  expect(issued.status).toBe(201)
  const { invitationUrl } = await issued.json() as { invitationUrl: string }
  const profileToken = new URL(invitationUrl).hash.slice('#profile-'.length)
  const useInvite = (action: 'preview' | 'join') =>
    postAsGuest('/api/invitations/' + action, { profileToken }, roomSync, { guestId: later.guestId, secret: 't'.repeat(43) })
  const preview = await useInvite('preview')
  expect(preview.status).toBe(200)
  expect(await preview.json()).toMatchObject({ profile: { id: free!.id, displayName: 'Reserved' } })
  expect(notify).not.toHaveBeenCalled()

  return { roomSync, idFromName, notify, useInvite, participantId: free!.id }
}

it('notifies only the claimed room and only on first profile invitation redemption', async () => {
  const { room } = fixture
  const { idFromName, notify, useInvite, participantId } = await liveProfileInvite()
  const joined = await useInvite('join')
  expect(joined.status).toBe(200)
  expect(await joined.json()).toEqual({ roomId: room.id, participantId })
  expect(notify).toHaveBeenCalledTimes(1)
  const replay = await useInvite('join')
  expect(replay.status).toBe(404)
  expect(await replay.json()).toEqual({ error: { code: 'invitation_not_found' } })
  expect(idFromName).toHaveBeenCalledExactlyOnceWith(room.id)
  expect(notify).toHaveBeenCalledTimes(1)
})

it('notifies for an added profile but keeps a rejected stale addition silent', async () => {
  const { roomSync, idFromName, notify } = notificationFixture()
  const { room, revision } = fixture
  const before = revision()
  const stale = await editRoom('participants', { displayName: 'Later', membershipVersion: 1 }, roomSync)
  expect(stale.status).toBe(500)
  expect(await stale.json()).toEqual({ error: { code: 'room_operation_failed' } })
  expect(revision()).toBe(before)
  expect(notify).not.toHaveBeenCalled()

  const added = await editRoom('participants', { displayName: ' Later ', membershipVersion: null }, roomSync)
  expect(added.status).toBe(201)
  expect(added.headers.has('Set-Cookie')).toBe(false)
  expect(await added.json()).toEqual({ id: expect.any(String), displayName: 'Later', claimed: false })
  expect(revision()).toBe(before + 1)
  expect(idFromName).toHaveBeenCalledExactlyOnceWith(room.id)
  expect(notify).toHaveBeenCalledTimes(1)
})

it('rejects a subject on leave and requires one on kick before writing', async () => {
  const { roomSync, notify } = notificationFixture()
  const { member, intent, revision } = fixture
  const before = revision()
  for (const body of [
    { action: 'leave', ...intent(), subjectId: member.participantId, subjectVersion: 0 },
    { action: 'kick', ...intent() },
  ]) {
    const response = await editRoom('membership', body, roomSync)
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: { code: 'invalid_body' } })
  }
  expect(revision()).toBe(before)
  expect(notify).not.toHaveBeenCalled()
})

it('publishes the rotated cookie and notifies only for a successful membership change', async () => {
  const { roomSync, idFromName, notify } = notificationFixture()
  const { sqlite, owner, room, member, intent } = fixture
  sqlite.prepare('UPDATE guest_sessions SET absolute_expires_at = idle_expires_at WHERE token_hash = ?').run(owner.hash)
  const kick = { action: 'kick', subjectId: member.participantId, subjectVersion: 0, ...intent() }
  const stale = await editRoom('membership', { ...kick, subjectVersion: 1 }, roomSync)
  expect(stale.status).toBe(409)
  expect(await stale.json()).toEqual({ error: { code: 'membership_changed' } })
  expect(stale.headers.has('Set-Cookie')).toBe(false)
  expect(notify).not.toHaveBeenCalled()

  const accepted = await editRoom('membership', kick, roomSync)
  expect(accepted.status).toBe(200)
  expect(await accepted.json()).toEqual({ participantId: member.participantId })
  expect(accepted.headers.get('Set-Cookie')).toMatch(/^__Host-splitparty=/)
  expect(idFromName).toHaveBeenCalledExactlyOnceWith(room.id)
  expect(notify).toHaveBeenCalledTimes(1)
})

it('notifies once per accepted room or free profile edit and stays silent on conflicts', async () => {
  const { roomSync, idFromName, notify } = notificationFixture()
  const { db, room, owner, now, intent } = fixture
  const free = await addUnclaimed(db, room.id, owner, { display: 'Free', normalized: 'free' }, now, 0)
  const profile = { participantId: free!.id, ...intent() }
  const taken = await editRoom('rename-profile', { ...profile, displayName: 'Owner' }, roomSync)
  expect(taken.status).toBe(409)
  expect(await taken.json()).toEqual({ error: { code: 'name_taken' } })
  expect(notify).not.toHaveBeenCalled()

  const renamed = await editRoom('rename-profile', { ...profile, displayName: ' New  name ' }, roomSync)
  expect(await renamed.json()).toEqual({ participantId: free!.id, displayName: 'New name' })
  expect(notify).toHaveBeenCalledTimes(1)
  const rejected = await editRoom('remove-profile', profile, roomSync)
  expect(rejected.status).toBe(409)
  expect(await rejected.json()).toEqual({ error: { code: 'membership_changed' } })
  expect(notify).toHaveBeenCalledTimes(1)

  const removed = await editRoom('remove-profile', { participantId: free!.id, ...intent() }, roomSync)
  expect(await removed.json()).toEqual({ participantId: free!.id })
  expect(notify).toHaveBeenCalledTimes(2)

  const sameName = { name: 'Gathering', actorVersion: 0, nameRevision: 0 }
  expect((await editRoom('rename', sameName, roomSync)).status).toBe(200)
  expect(notify).toHaveBeenCalledTimes(3)
  const stale = await editRoom('rename', sameName, roomSync)
  expect(stale.status).toBe(409)
  expect(await stale.json()).toEqual({ error: { code: 'room_name_changed' } })
  expect(notify).toHaveBeenCalledTimes(3)
  expect(idFromName.mock.calls).toEqual([[room.id], [room.id], [room.id]])
})

it.each([
  ['unexpected storage error', 500, 'room_operation_failed'],
  ['roster_full UNIQUE constraint failed: participants.room_id, participants.normalized_name', 409, 'roster_full'],
] as const)('preserves room write failure precedence for %s', async (message, status, code) => {
  const { roomSync, notify } = notificationFixture()
  fixture.hooks.beforeFirst = async sql => {
    if (sql.includes('UPDATE rooms SET name =')) throw new Error(message)
  }
  const response = await editRoom('rename', { name: 'Change', actorVersion: 0, nameRevision: 0 }, roomSync)
  expect(response.status).toBe(status)
  expect(await response.json()).toEqual({ error: { code } })
  expect(notify).not.toHaveBeenCalled()
})

function requestDeletion(method: 'GET' | 'POST', roomSync: DurableObjectNamespace) {
  const url = new URL('https://example.test/api/rooms/' + fixture.room.id + '/delete')
  const headers = {
    Origin: url.origin,
    Cookie: '__Host-splitparty=' + 's'.repeat(43),
    'X-Expected-Guest-Id': fixture.owner.guestId,
  }
  return worker.fetch(new Request(url, { method, headers }), { DB: fixture.db, ROOM_SYNC: roomSync })
}

it('rejects a live claim overtaken by deletion and resumes the rolled-back cleanup slice on schedule', async () => {
  const { sqlite, hooks, room, outsider, seedRoom } = fixture
  const neighbor = await seedRoom({
    session: outsider, name: 'Other room', profile: { display: 'Other', normalized: 'other' },
    token: 'z'.repeat(43), dailyLimit: 5,
  })
  const neighborState = () => ({
    room: sqlite.prepare('SELECT * FROM rooms WHERE id = ?').get(neighbor.id),
    participants: sqlite.prepare('SELECT * FROM participants WHERE room_id = ?').all(neighbor.id),
  })
  const before = neighborState()
  expect(before.participants).toHaveLength(1)
  const { roomSync, useInvite, participantId, notify } = await liveProfileInvite()
  const refs = () => sqlite.prepare('SELECT * FROM expense_participant_refs WHERE room_id = ? ORDER BY participant_id').all(room.id)
  const originalRefs = refs()
  expect(originalRefs).toHaveLength(2)

  // Abort the stage advance after deleting the first slice. The entire D1 batch must roll back.
  const interrupt = vi.fn(() => 1)
  sqlite.function('interrupt_cleanup', interrupt)
  sqlite.exec(`CREATE TRIGGER interrupt_slice BEFORE UPDATE OF stage ON room_cleanup
    WHEN interrupt_cleanup() BEGIN SELECT RAISE(ABORT, 'interrupted'); END`)
  let deletion: Response | undefined
  hooks.beforeFirst = async sql => {
    if (!sql.includes('UPDATE participants SET guest_id = ?')) return
    // Suspend this exact claim immediately before its UPDATE until deletion commits.
    hooks.beforeFirst = undefined
    fixture.advance(Math.ceil(Date.now() / 1000) - fixture.now)
    deletion = await requestDeletion('POST', roomSync)
  }
  const claim = await useInvite('join')
  expect(interrupt).toHaveBeenCalledTimes(1)
  expect(deletion?.status).toBe(202)
  expect(await deletion?.json()).toEqual({ purgePending: true })
  expect(claim.status).toBe(404)
  expect(await claim.json()).toEqual({ error: { code: 'invitation_not_found' } })
  expect(notify).toHaveBeenCalledTimes(1)
  expect(sqlite.prepare('SELECT guest_id FROM participants WHERE id = ?').get(participantId)).toEqual({ guest_id: null })
  expect(refs()).toEqual(originalRefs)
  expect(sqlite.prepare('SELECT stage FROM room_cleanup WHERE room_id = ?').get(room.id)).toEqual({ stage: 0 })
  expect(await (await requestDeletion('GET', roomSync)).json()).toEqual({ state: 'pending' })

  sqlite.exec('DROP TRIGGER interrupt_slice')
  for (let i = 0; i < 2; i++) {
    await worker.scheduled({} as ScheduledController, { DB: fixture.db })
    expect(await (await requestDeletion('GET', roomSync)).json()).toEqual({ state: 'gone' })
    expect(refs()).toEqual([])
    expect(sqlite.prepare('SELECT * FROM room_cleanup').all()).toEqual([])
    expect(neighborState()).toEqual(before)
    expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  }
})

it('does not accept or notify when the deletion write fails', async () => {
  const { roomSync, notify } = notificationFixture()
  fixture.hooks.beforeFirst = async sql => {
    if (sql.includes('UPDATE rooms SET deleted_at')) throw new Error('Write unavailable')
  }
  expect((await requestDeletion('POST', roomSync)).status).toBe(500)
  expect(await (await requestDeletion('GET', roomSync)).json()).toEqual({ state: 'available' })
  expect(notify).not.toHaveBeenCalled()
})

it('reports accepted deletion when only the final verification fails', async () => {
  const { hooks, room, sqlite, executedSql } = fixture
  const { roomSync, notify } = notificationFixture()
  fixture.advance(Math.ceil(Date.now() / 1000) - fixture.now)
  const verify = vi.fn(() => { throw new Error('Verification unavailable') })
  hooks.beforeFirst = async sql => {
    if (sql === 'SELECT 1 FROM rooms WHERE id=?') verify()
  }

  const result = await requestDeletion('POST', roomSync)
  expect(verify).toHaveBeenCalledTimes(1)
  expect(result.status).toBe(202)
  expect(await result.json()).toEqual({ purgePending: true })
  expect(sqlite.prepare('SELECT id FROM rooms WHERE id=?').get(room.id)).toBeUndefined()
  expect(await (await requestDeletion('GET', roomSync)).json()).toEqual({ state: 'gone' })
  expect(executedSql.filter(sql => sql.includes('UPDATE rooms SET deleted_at'))).toHaveLength(1)
  expect(notify).toHaveBeenCalledTimes(1)
})

it('keeps deletion committed when cleanup fails and lets the organizer resume it', async () => {
  const { roomSync, idFromName, notify } = notificationFixture()
  const { hooks, executedSql, db, room } = fixture
  let cleanupFailed = false
  hooks.beforeFirst = async sql => {
    if (!sql.includes('INSERT INTO room_cleanup')) return
    cleanupFailed = true
    throw new Error('Cleanup unavailable')
  }
  const accepted = await requestDeletion('POST', roomSync)
  expect(cleanupFailed).toBe(true)
  expect(accepted.status).toBe(202)
  expect(await accepted.json()).toEqual({ purgePending: true })
  expect(await getRoomSync(db, room.id)).toBeNull()

  hooks.beforeFirst = undefined
  const pending = await requestDeletion('GET', roomSync)
  expect(await pending.json()).toEqual({ state: 'pending' })
  expect(idFromName).toHaveBeenCalledExactlyOnceWith(room.id)
  // SQLite's fixture clock can lag the HTTP timestamp that set purge_at.
  fixture.advance(Math.floor(Date.now() / 1000) - fixture.now)
  const resumed = await requestDeletion('POST', roomSync)
  expect(resumed.status).toBe(200)
  expect(await resumed.json()).toEqual({ purgePending: false })
  expect(executedSql.filter(sql => sql.includes('UPDATE rooms SET deleted_at'))).toHaveLength(1)
  const gone = await requestDeletion('GET', roomSync)
  expect(await gone.json()).toEqual({ state: 'gone' })
  expect(idFromName.mock.calls).toEqual([[room.id], [room.id]])
  expect(notify).toHaveBeenCalledTimes(2)
})

it.each(['GET', 'POST'] as const)('rejects %s deletion if the session ends after reading the room', async method => {
  const { roomSync, notify } = notificationFixture()
  const { hooks, sqlite, owner, db, room } = fixture
  hooks.afterFirst = sql => {
    if (!sql.includes('r.organizer_guest_id')) return
    hooks.afterFirst = undefined
    sqlite.prepare('UPDATE guest_sessions SET revoked_at = unixepoch() WHERE token_hash = ?').run(owner.hash)
  }
  const response = await requestDeletion(method, roomSync)
  expect(notify).not.toHaveBeenCalled()
  expect(response.status).toBe(401)
  expect(await response.json()).toEqual({ error: { code: 'session_required' } })
  expect(await getRoomSync(db, room.id)).not.toBeNull()
})

it('invalidates deletion once despite grant revocation and ignores physical cleanup', async () => {
  const f = fixture
  await changeMembership(f.db, f.room.id, f.owner, { action: 'kick', ...f.intent(), subjectId: f.member.participantId, subjectVersion: 0 })
  await changeMembership(f.db, f.room.id, f.owner, { action: 'grant', ...f.intent(), subjectId: f.member.participantId, subjectVersion: 1 })
  const before = f.revision()
  expect(await beginRoomDeletion(f.db, f.room.id, f.owner, f.now)).toBe('accepted')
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
  const other = await f.seedRoom({
    session: f.outsider, name: 'Elsewhere', profile: { display: 'Outside', normalized: 'outside' },
    token: 'z'.repeat(43), dailyLimit: 5,
  })
  const sessions = () => f.sqlite.prepare('SELECT * FROM guest_sessions ORDER BY token_hash').all()
  const originalSessions = sessions()
  const writes = () => f.sqlite.prepare('SELECT total_changes() AS n').get()?.n
  const beforeWrites = writes()
  const state = await getRoomSync(f.db, f.room.id)
  expect(state).toEqual({ revision: f.revision(), expiresAt: f.now + 86_400 })
  const valid = await validateRoomSubscribers(f.db, f.room.id,
    [f.owner, f.owner, f.memberSession, f.outsider, { hash: f.owner.hash, guestId: f.memberSession.guestId }])
  expect(valid.map(entry => entry.guestId).sort()).toEqual(['member', f.owner.guestId].sort())
  expect(valid.every(entry => entry.expiresAt === f.now + 3600)).toBe(true)
  expect(await validateRoomSubscribers(f.db, other.id, [f.owner, f.memberSession, f.outsider])).toEqual([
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
    const item = f.legacyExpense()
    const edited = await changeExpense(f.db, {
      ...f.ownerExpenseScope(), expenseId: item.id, expectedRevision: 1,
      kind: 'edit', input: { ...f.input, amount: 15_000 },
    })
    expect(edited).toMatchObject({ kind: 'applied', expense: { id: item.id, amount: 15_000, revision: 2 } })
    const deleted = await changeExpense(f.db, {
      ...f.ownerExpenseScope(), expenseId: item.id, expectedRevision: 2, kind: 'delete',
    })
    expect(deleted).toMatchObject({ kind: 'applied', expense: { id: item.id, revision: 3, deleted_at: f.now } })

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
    const { id } = f.legacyExpense()
    const amount = () => f.sqlite.prepare('SELECT amount FROM expenses WHERE id=?').get(id)
    expect(amount()).toMatchObject({ amount: f.input.amount })
    f.sqlite.exec(readFileSync('migrations/0038_room_currency.sql', 'utf8'))
    expect(f.sqlite.prepare('SELECT currency FROM rooms WHERE id=?').get(f.room.id)).toMatchObject({ currency: 'UAH' })
    expect(() => f.sqlite.prepare("UPDATE rooms SET currency='EUR' WHERE id=?").run(f.room.id)).toThrow(/room_currency_immutable/)
    expect(amount()).toMatchObject({ amount: f.input.amount })
  } finally { f.sqlite.close() }
})

it.each([
  { statements: 3, history: false, personal: false },
  { statements: 4, history: false, personal: true },
  { statements: 5, history: true, personal: false },
  { statements: 6, history: true, personal: true },
])('reads an active snapshot in one $statements-statement transaction', async ({ statements, history, personal }) => {
  const f = fixture
  const item = await f.addExpense()
  const batch = vi.spyOn(f.db, 'batch')
  try {
    const result = await activeExpenseSnapshot(f.db, f.room.id, f.memberSession, {
      knownFinalized: history ? 0 : undefined, pairedHistory: history, personalHint: personal ? null : undefined,
    })
    expect(batch).toHaveBeenCalledTimes(1)
    expect(batch.mock.calls[0][0]).toHaveLength(statements)
    expect(result).toMatchObject({ finalizedCount: 0, expenses: [{ id: item.id }] })
    if (personal) expect(result?.personal).toBeDefined()
    else expect(result).not.toHaveProperty('personal')
    if (history) expect(result).toMatchObject({ rounds: null, finalized: null })
    else {
      expect(result).not.toHaveProperty('rounds')
      expect(result).not.toHaveProperty('finalized')
    }
  } finally { batch.mockRestore() }
})

it('rejects a truncated snapshot instead of accepting it as a shorter batch', async () => {
  const f = fixture
  const runBatch = f.db.batch.bind(f.db)
  const batch = vi.spyOn(f.db, 'batch').mockImplementationOnce(async statements => {
    const groups = await runBatch(statements)
    expect(groups).toHaveLength(6)
    return groups.slice(0, -1)
  })
  try {
    await expect(activeExpenseSnapshot(f.db, f.room.id, f.memberSession, {
      pairedHistory: true, personalHint: null,
    })).rejects.toThrow('Incomplete active expense snapshot')
  } finally { batch.mockRestore() }
})

it('distinguishes unchanged history from a requested empty history', async () => {
  const f = fixture
  const read = (known: number, paired: boolean) => activeExpenseSnapshot(f.db, f.room.id, f.memberSession, { knownFinalized: known, pairedHistory: paired })
  expect(await read(0, false)).toMatchObject({ rounds: [], finalized: null })
  expect(await read(1, true)).toMatchObject({ rounds: [], finalized: [] })
  expect(await read(1, false)).toMatchObject({ rounds: [], finalized: [] })
  expect(await activeExpenseSnapshot(f.db, f.room.id, f.outsider)).toBeNull()
})

it('restricts single-step expense reuse to the authorized current viewer and a complete roster', async () => {
  const f = fixture, base = f.revision()
  const read = (rev:number) => readExpenseChange(f.db,f.room.id,f.memberSession,rev)
  const item = await f.addExpense()
  expect(await read(base)).toMatchObject({ viewer:f.member.participantId, change:{id:item.id}, expenseUsage:{additions:1,edits:0} })
  expect(await read(base-1)).toBeNull()
  expect(await readExpenseChange(f.db,f.room.id,f.outsider,base)).toBeNull()
  await changeExpense(f.db, {
    ...f.ownerExpenseScope(), expenseId: item.id, expectedRevision: 1, kind: 'delete',
  })
  expect(await read(base+1)).toMatchObject({change:{id:item.id,deletedAt:f.now},expenseUsage:{additions:1,edits:0}})
  await addUnclaimed(f.db,f.room.id,f.owner,{display:'Reserved',normalized:'reserved'},f.now,0)
  const start = f.revision()
  await f.addExpense()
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
  const item = await f.addExpense(input)
  expect(await read(base,'11')).toBeNull()
  expect(await read(base,'1')).toBeNull()
  expect(await read(base)).toBeNull()
  expect(await read(base,'01')).toMatchObject({change:{id:item.id}})
  expect(await read(base,'10')).toBeNull()
  expect(await readExpenseChange(f.db,f.room.id,f.outsider,base,'01')).toBeNull()
  await changeExpense(f.db, {
    ...f.ownerExpenseScope(), expenseId: item.id, expectedRevision: 1,
    kind: 'edit', input: { ...input, amount: 18_300 },
  })
  expect(await read(base+1,'01')).toMatchObject({change:{id:item.id,amount:18300}})
  expect(await read(base,'01')).toBeNull()
  await changeExpense(f.db, {
    ...f.ownerExpenseScope(), expenseId: item.id, expectedRevision: 2, kind: 'delete',
  })
  expect(await read(base+2,'01')).toBeNull()
  expect(await read(base+2,'11')).toMatchObject({change:{id:item.id,deletedAt:f.now}})
  f.advance(86400)
  expect(await read(base+2,'11')).toBeNull()
})

function expenseRequests({ includeOverview = false } = {}) {
  const f = fixture
  const url = new URL('https://example.test/api/rooms/' + f.room.id + '/expenses')
  const headers = {
    Origin: url.origin,
    Cookie: '__Host-splitparty=' + 's'.repeat(43),
    'X-Expected-Guest-Id': f.owner.guestId,
    'X-Membership-Version': '0',
    'X-Roster-Version': String(f.roster()),
    'Content-Type': 'application/json',
    'X-SplitParty-Finance': 'expense-allocation-v4',
  }
  const createHeaders = {
    ...headers,
    'X-SplitParty-Finance': 'expense-create-v5',
    'Idempotency-Key': crypto.randomUUID(),
    ...(includeOverview && { 'X-SplitParty-Overview': '1' }),
  }
  const { roomSync, idFromName, get, notify } = notificationFixture()
  const env = { DB: f.db, ROOM_SYNC: roomSync }
  const post = (ctx?: NotificationContext) => worker.fetch(new Request(url, {
    headers: createHeaders, method: 'POST', body: JSON.stringify(f.input),
  }), env, ctx)
  function detail(id: string, method: 'GET' | 'PATCH' | 'DELETE', data?: object) {
    return worker.fetch(new Request(url + '/' + id, { headers, method, body: JSON.stringify(data) }), env)
  }
  return { post, detail, idFromName, get, notify }
}

it.each([
  ['original', 'retry'],
  ['retry', 'original'],
])('stores and notifies once when the %s request wins', async (winner, replay) => {
  const f = fixture
  const { post, idFromName, get, notify } = expenseRequests()
  const before = f.revision()
  const completions: { request: string, status: number, notifications: number, receipt: unknown }[] = []
  async function submit(request: 'original' | 'retry') {
    const response = await post()
    completions.push({
      request, status: response.status, notifications: notify.mock.calls.length, receipt: await response.json(),
    })
  }

  let rowsBeforeRetry: number | undefined
  if (winner === 'retry') {
    f.hooks.beforeFirst = async sql => {
      if (!sql.startsWith('INSERT INTO expenses')) return
      f.hooks.beforeFirst = undefined
      rowsBeforeRetry = f.sqlite.prepare('SELECT id FROM expenses').all().length
      await submit('retry')
    }
  }
  await submit('original')
  if (winner === 'original') await submit('retry')
  else expect(rowsBeforeRetry).toBe(0)

  const stored = f.sqlite.prepare('SELECT id, amount FROM expenses').all()
  expect(stored).toEqual([{ id: expect.any(String), amount: f.input.amount }])
  const receipt = { expense: { id: stored[0].id } }
  expect(completions).toMatchObject([
    { request: winner, status: 201, notifications: 1, receipt },
    { request: replay, status: 200, notifications: 1, receipt },
  ])
  expect(f.revision()).toBe(before + 1)
  expect(f.sqlite.prepare('SELECT expense_additions FROM rooms').get()?.expense_additions).toBe(1)

  expect(idFromName).toHaveBeenCalledExactlyOnceWith(f.room.id)
  expect(get).toHaveBeenCalledExactlyOnceWith('room-object')
  expect(notify).toHaveBeenCalledOnce()
  const [[request]] = notify.mock.calls
  expect(request.method).toBe('POST')
  expect(new URL(request.url).pathname).toBe('/notify')
  expect(request.headers.get('X-SplitParty-Room')).toBe(f.room.id)
})

it('upgrades populated 0040, accepts legacy inserts and protects the original operation through deletion', async () => {
  const f = await makeFixture(40)
  try {
    f.legacyExpense()
    const before = f.sqlite.prepare('SELECT * FROM expenses').get()
    f.sqlite.exec(readFileSync('migrations/0041_expense_operations.sql', 'utf8'))
    expect(f.sqlite.prepare('SELECT * FROM expenses').get()).toEqual({ ...before, operation_id: null, operation_hash: null })
    f.legacyExpense()
    const item = await f.addExpense()
    const pair = () => f.sqlite.prepare('SELECT operation_id,operation_hash FROM expenses WHERE id=?').get(item.id)
    const original = pair()!
    expect(original.operation_id).toBeTruthy()
    for (const change of ['operation_id=NULL', 'operation_hash=NULL', 'operation_id=NULL,operation_hash=NULL']) {
      expect(() => f.sqlite.prepare('UPDATE expenses SET revision=revision+1,' + change + ' WHERE id=?').run(item.id))
        .toThrow(/expense_operation_immutable/)
    }
    const insert = f.sqlite.prepare(`INSERT OR REPLACE INTO expenses
      (id,room_id,description,amount,payer_id,consumer_ids,creator_id,last_actor_id,created_at,updated_at,revision,
       allocation_policy,operation_id,operation_hash)
      SELECT ?,room_id,description,amount,payer_id,consumer_ids,creator_id,creator_id,unixepoch(),unixepoch(),1,
       allocation_policy,?,? FROM expenses WHERE id=?`)
    expect(() => insert.run(crypto.randomUUID(),null,original.operation_hash,item.id)).toThrow(/CHECK/)
    expect(() => insert.run(crypto.randomUUID(),crypto.randomUUID(),null,item.id)).toThrow(/CHECK/)
    const deleted = await changeExpense(f.db, {
      ...f.ownerExpenseScope(), expenseId: item.id, expectedRevision: 1, kind: 'delete',
    })
    expect(deleted).toMatchObject({ kind: 'applied', expense: { id: item.id, revision: 2, deleted_at: f.now } })

    f.sqlite.exec('PRAGMA recursive_triggers=OFF')
    expect(() => insert.run(crypto.randomUUID(),original.operation_id,original.operation_hash,item.id))
      .toThrow(/expense_replacement_forbidden/)
    expect(pair()).toEqual(original)
    expect(f.sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  } finally { f.sqlite.close() }
})

it('rejects a PATCH with only a revision without deleting or signaling the expense', async () => {
  const { id } = await fixture.addExpense()
  const { detail, notify } = expenseRequests()
  const before = fixture.revision()

  const response = await detail(id, 'PATCH', { expectedRevision: 1 })
  expect(response.status).toBe(400)
  expect(await response.json()).toEqual({ error: { code: 'invalid_body' } })
  expect(fixture.revision()).toBe(before)
  expect(fixture.sqlite.prepare('SELECT revision, deleted_at FROM expenses WHERE id=?').get(id))
    .toEqual({ revision: 1, deleted_at: null })
  expect(notify).not.toHaveBeenCalled()
})

it('signals applied edits, canonical no-ops and deletion, but skips reads and refused edits', async () => {
  const f = fixture
  const { id } = await f.addExpense()
  const { detail, notify, idFromName } = expenseRequests()
  const before = f.revision()
  expect((await detail(id, 'GET')).status).toBe(200)
  expect(notify).not.toHaveBeenCalled()

  const edit = { ...f.input, amount: 15_000, expectedRevision: 1 }
  const applied = await detail(id, 'PATCH', edit)
  expect(applied.status).toBe(200)
  expect(f.revision()).toBe(before + 1)
  expect(notify).toHaveBeenCalledTimes(1)

  const equivalent = { ...edit, description: '  Food  ', consumerIds: [...edit.consumerIds].reverse() }
  const unchanged = await detail(id, 'PATCH', { ...equivalent, expectedRevision: 2 })
  expect(unchanged.status).toBe(200)
  expect(await unchanged.json()).toEqual(await applied.json())
  expect(f.revision()).toBe(before + 1)
  expect(notify).toHaveBeenCalledTimes(2)

  const stale = await detail(id, 'PATCH', equivalent)
  expect(stale.status).toBe(409)
  expect(await stale.json()).toEqual({ error: { code: 'stale_expense_revision' } })
  expect(notify).toHaveBeenCalledTimes(2)

  const deleted = await detail(id, 'DELETE', { expectedRevision: 2 })
  expect(deleted.status).toBe(200)
  expect(f.revision()).toBe(before + 2)
  expect(notify).toHaveBeenCalledTimes(3)
  expect(idFromName.mock.calls).toEqual([[f.room.id], [f.room.id], [f.room.id]])
})

it('returns the receipt while the notification is pending and schedules nothing on replay', async () => {
  const { post, notify } = expenseRequests()
  const waitUntil = vi.fn<NotificationContext['waitUntil']>()
  let finish!: (reply: Response) => void
  notify.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))

  const created = await post({ waitUntil })
  expect(created.status).toBe(201)
  expect(waitUntil).toHaveBeenCalledOnce()
  const scheduled = waitUntil.mock.calls[0][0]
  const pending = Symbol('pending')
  expect(await Promise.race([scheduled, pending])).toBe(pending)
  finish(new Response(null, { status: 204 }))
  await scheduled

  const replay = await post({ waitUntil })
  expect(replay.status).toBe(200)
  expect(await replay.json()).toEqual(await created.json())
  expect(waitUntil).toHaveBeenCalledOnce()
  expect(notify).toHaveBeenCalledOnce()
})

it.each(['binding', 'network', 'refusal'])('preserves a committed expense on notification %s failure', async failure => {
  const { post, idFromName, notify } = expenseRequests()
  if (failure === 'binding') idFromName.mockImplementationOnce(() => { throw new Error('Binding failed') })
  if (failure === 'network') notify.mockRejectedValueOnce(new Error('Network failed'))
  if (failure === 'refusal') notify.mockResolvedValueOnce(new Response(null, { status: 503 }))

  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  try {
    const response = await post()
    expect(response.status).toBe(201)
    const stored = fixture.sqlite.prepare('SELECT id FROM expenses').all()
    expect(stored).toEqual([{ id: expect.any(String) }])
    expect(await response.json()).toMatchObject({ expense: { id: stored[0].id } })
    expect(idFromName).toHaveBeenCalledExactlyOnceWith(fixture.room.id)
    expect(notify).toHaveBeenCalledTimes(failure === 'binding' ? 0 : 1)
    expect(warn).toHaveBeenCalledExactlyOnceWith('Room sync notification deferred to repair')
  } finally {
    warn.mockRestore()
  }
})

it('keeps the receipt and notification when access is revoked before the overview read', async () => {
  const f = fixture
  const { post, notify } = expenseRequests({ includeOverview: true })
  f.hooks.afterFirst = sql => {
    if (!sql.startsWith('INSERT INTO expenses')) return
    f.sqlite.prepare('UPDATE guest_sessions SET revoked_at=unixepoch() WHERE token_hash=?').run(f.owner.hash)
  }

  const response = await post()
  expect(response.status).toBe(201)
  const session = f.sqlite.prepare('SELECT revoked_at FROM guest_sessions WHERE token_hash=?').get(f.owner.hash)
  expect(session?.revoked_at).toBe(f.now)
  const stored = f.sqlite.prepare('SELECT id FROM expenses').all()
  expect(stored).toEqual([{ id: expect.any(String) }])
  expect(await response.json()).toEqual({ expense: expect.objectContaining({ id: stored[0].id }), overview: null })
  expect(f.sqlite.prepare('SELECT expense_additions FROM rooms').get()?.expense_additions).toBe(1)
  expect(notify).toHaveBeenCalledOnce()
})

it('rejects a purchase if the roster changes between authorization and insert', async () => {
  const f = fixture
  const { post, notify } = expenseRequests()
  const roster = f.roster()
  const revision = f.revision()
  f.hooks.beforeFirst = async sql => {
    if (!sql.startsWith('INSERT INTO expenses')) return
    f.hooks.beforeFirst = undefined
    await addUnclaimed(f.db, f.room.id, f.owner, { display: 'Later', normalized: 'later' }, f.now, 0)
  }

  const refused = await post()
  expect(f.roster()).toBe(roster + 1)
  expect(refused.status).toBe(409)
  expect(await refused.json()).toEqual({ error: { code: 'membership_changed' } })
  expect(f.sqlite.prepare('SELECT id FROM expenses').all()).toEqual([])
  expect(f.sqlite.prepare('SELECT expense_id FROM expense_participant_refs').all()).toEqual([])
  expect(f.sqlite.prepare('SELECT expense_additions FROM rooms').get()?.expense_additions).toBe(0)
  expect(f.revision()).toBe(revision + 1)
  expect(notify).not.toHaveBeenCalled()

  const { post: refreshed } = expenseRequests()
  expect((await refreshed()).status).toBe(201)
})

it('replays a settled purchase in a closed room but refuses the same purchase with a new key', async () => {
  const f = fixture
  const { post, notify } = expenseRequests()
  const created = await post()
  expect(created.status).toBe(201)
  const { expense } = await created.json<{ expense: { id: string, revision: number } }>()
  const selection = [{ expenseId: expense.id, expectedRevision: expense.revision }]
  const balances = calculateRoundBalances(f.input.consumerIds, [{ ...f.input, allocationPolicy: newAllocationPolicy }])
  const round = await finalizeRound(f.db, { ...f.ownerExpenseScope(), selection, balances })
  f.sqlite.prepare('UPDATE rooms SET closed_at=unixepoch() WHERE id=?').run(f.room.id)
  const revision = f.revision()

  const replay = await post()
  expect(replay.status).toBe(200)
  expect(await replay.json()).toEqual({ expense: { ...expense, settlementRoundId: round.id } })
  expect(notify).toHaveBeenCalledOnce()

  const { post: newPurchase, notify: notifyNew } = expenseRequests()
  const refused = await newPurchase()
  expect(refused.status).toBe(409)
  expect(await refused.json()).toEqual({ error: { code: 'room_closed' } })
  expect(notifyNew).not.toHaveBeenCalled()
  expect(f.revision()).toBe(revision)
  expect(f.sqlite.prepare('SELECT id FROM expenses').all()).toEqual([{ id: expense.id }])
})

it.each(['roster', 'revoke', 'expire'])('checks access again before recovering after %s', async cutoff => {
  const f = fixture
  const { post } = expenseRequests()
  expect((await post()).status).toBe(201)
  const before = f.revision()
  let reached = false
  f.hooks.beforeFirst = async sql => {
    if (!sql.startsWith('SELECT * FROM expenses') || !sql.includes('operation_id')) return
    reached = true
    if (cutoff === 'expire') f.advance(86_400)
    if (cutoff === 'revoke') f.sqlite.prepare('UPDATE guest_sessions SET revoked_at=unixepoch() WHERE token_hash=?').run(f.owner.hash)
    if (cutoff === 'roster') await addUnclaimed(f.db, f.room.id, f.owner, { display: 'Later', normalized: 'later' }, f.now, 0)
  }
  const result = await post()
  expect(reached).toBe(true)
  expect(result.status).toBe(cutoff === 'roster' ? 409 : 404)
  expect(await result.json()).toEqual({ error: { code: cutoff === 'roster' ? 'membership_changed' : 'room_not_found' } })
  expect(f.revision()).toBe(before + Number(cutoff === 'roster'))
})

it('signals only a sealed settlement, even when the execution context has already closed', async () => {
  const { db, room, owner, roster, addExpense } = fixture
  const expense = await addExpense()
  const selection = [{ expenseId: expense.id, expectedRevision: expense.revision }]
  const { roomSync, idFromName, notify } = notificationFixture()
  const waitUntil = vi.fn(() => { throw new Error('Context disposed') })
  const url = 'https://example.test/api/rooms/' + room.id + '/settlements'
  const send = (suffix: string, body?: object) => worker.fetch(new Request(url + suffix, {
    headers: {
      Origin: 'https://example.test', Cookie: '__Host-splitparty=' + 's'.repeat(43),
      'X-Expected-Guest-Id': owner.guestId, 'X-Membership-Version': '0', 'X-Roster-Version': String(roster()),
      'X-SplitParty-Finance': 'expense-allocation-v4', 'Content-Type': 'application/json',
    },
    method: body ? 'POST' : 'GET', body: JSON.stringify(body),
  }), { DB: db, ROOM_SYNC: roomSync }, { waitUntil })
  expect((await send('/preview', { selection })).status).toBe(200)
  expect((await send('')).status).toBe(200)
  expect((await send('', { selection })).status).toBe(400)
  expect(idFromName).not.toHaveBeenCalled()
  const sealed = await send('', { selection, confirmed: true })
  expect(sealed.status).toBe(201)
  const { round } = await sealed.json<{ round: { id: string } }>()
  const detail = await send('/' + round.id)
  expect(detail.status).toBe(200)
  await expect(detail.json()).resolves.toMatchObject({ selection, balances: expect.any(Array), audit: { action: 'round_finalized' } })
  expect((await send('', { selection, confirmed: true })).status).toBe(409)
  expect(idFromName).toHaveBeenCalledExactlyOnceWith(room.id)
  expect(notify).toHaveBeenCalledOnce()
  expect(waitUntil).toHaveBeenCalledExactlyOnceWith(expect.any(Promise))
})

it.each([
  ['expense_limit_reached', 409, 'expense_limit_reached'],
  ['invalid_expense_references', 400, 'invalid_participants'],
  ['unrecognized_failure', 500, 'expense_operation_failed'],
] as const)('keeps the HTTP outcome and suppresses notifications after a failed insert (%s)', async (reason, status, code) => {
  fixture.sqlite.exec(`CREATE TRIGGER abort_expense BEFORE INSERT ON expenses BEGIN SELECT RAISE(ABORT,'${reason}'); END`)
  const { post, notify } = expenseRequests()
  const response = await post()
  expect(response.status).toBe(status)
  await expect(response.json()).resolves.toEqual({ error: { code } })
  expect(notify).not.toHaveBeenCalled()
  expect(fixture.sqlite.prepare('SELECT count(*) AS n FROM expenses').get()?.n).toBe(0)
})
