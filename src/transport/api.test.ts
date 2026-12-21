import { checkAndRememberPolicies, deleteExpense, editExpense, pendingExpenses, readExpense, readExpenses } from '../expenses/api/expenses'
import { finalizeSettlement, matchesExpenseBalances, previewSettlement, readSettlementRound } from '../expenses/api/settlements'
import { readCalculation } from '../expenses/api/calculations'
import { readRoomDetails, readRoomOverview } from '../rooms/api/room-overview'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ApiError, isAmbiguousWrite, localizedInvitationUrl, record, request, type RoomExpense } from './api'
import { identityApi } from '../identity/identity-api'
import { createExpense } from '../expenses/api/create-expense'
import { issueProfileInvitation, readRoomInvitation } from '../rooms/api/room-invitation'
import { addParticipant, recentlyChangedFreeProfile, removeProfile, renameProfile } from '../rooms/api/free-profiles'
import { changeMembership } from '../rooms/api/change-membership'
import { createRoom } from '../rooms/api/create-room'
import { readRoomAllowance } from '../rooms/api/creation-limits'
import { deleteRoom, readDeletionState } from '../rooms/api/delete-room'
import { listRooms } from '../rooms/api/room-lists'
import { joinRoom, previewInvitation } from '../rooms/api/join-room'

const financialResponse = (body: unknown) => Response.json(body, { headers: { 'X-SplitParty-Finance': 'expense-allocation-v4' } })

const first = '56c780fb-7d23-4b7f-8983-cd4f011da698'
const second = 'c3bb0848-fa31-4f67-abc4-40aac333c3f7'
afterEach(() => vi.unstubAllGlobals())

describe('same-origin API', () => {
  it('keeps financial detail IDs distinct and cancels each in-flight read', async () => {
    const guest = first
    const roomId = second
    const expenseId = 'e27d073c-9faf-40ce-b23d-b8d1e2234381'
    const roundId = 'f579cb12-07a6-418b-87b2-d2fa902eb94d'
    const fetch = vi.fn<typeof globalThis.fetch>((_, init) => new Promise<Response>((_, reject) => {
      const signal = init?.signal
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    }))
    vi.stubGlobal('fetch', fetch)

    for (const [path, read] of [
      [`expenses/${expenseId}`, (signal: AbortSignal) => readExpense({ guest, roomId, expenseId, signal })],
      [`settlements/${roundId}`, (signal: AbortSignal) => readSettlementRound({ guest, roomId, roundId, signal })],
    ] as const) {
      const controller = new AbortController()
      const pending = read(controller.signal)
      expect(fetch).toHaveBeenLastCalledWith(`/api/rooms/${roomId}/${path}`, expect.objectContaining({
        method: 'GET', headers: expect.objectContaining({ 'X-Expected-Guest-Id': guest }),
      }))
      controller.abort()
      await expect(pending).rejects.toBe(controller.signal.reason)
    }
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('offers departed-participant confirmation only for complete impact data', async () => {
    const entry = {
      participantId: first, displayName: 'Max', payerBefore: second, payerAfter: null,
      before: 10, after: 0, receivingBefore: 0, receivingAfter: 0, beforePairs: [], afterPairs: [],
    }
    const error = { code: 'departed_expense_impact', rosterVersion: 2, impactDigest: 'a'.repeat(64), impact: [entry] }
    const refused = (impact: unknown) => Response.json({ error: { ...error, impact } }, { status: 409 })
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(refused([entry]))
      .mockResolvedValueOnce(refused([{ ...entry, afterPairs: [{ amount: -1 }] }])))
    const remove = () => deleteExpense({ guest: first, roomId: second, id: first, expectedRevision: 1 })
    await expect(remove()).rejects.toMatchObject({
      code: error.code, impact: { entries: [entry], rosterVersion: 2, digest: error.impactDigest },
    })
    await expect(remove()).rejects.toMatchObject({ code: error.code, impact: undefined })
  })

  it('adds exactly one language to real invitation URLs without changing their credential', () => {
    const origin = 'https://splitparty.test'
    const token = 'aB_-'.repeat(10) + 'Cde'
    for (const fragment of ['#' + token, '#profile-' + token]) {
      const url = origin + '/join'
      expect(localizedInvitationUrl(url + fragment, 'uk', origin)).toBe(url + '?lang=uk' + fragment)
      expect(localizedInvitationUrl(url + '?lang=uk&lang=uk' + fragment, 'en', origin)).toBe(url + '?lang=en' + fragment)
    }
    for (const value of [origin + '/recover#' + token, origin + '/connect#' + token, 'https://other.test/join#' + token,
      origin + '/#join', origin + '/join#invalid', origin + '/join?token=demo#' + token]) {
      expect(localizedInvitationUrl(value, 'en', origin)).toBe(value)
    }
  })

  it('reads one room invitation with cancellation and rejects credentials outside the fragment', async () => {
    const origin = 'https://splitparty.test'
    const token = 'a'.repeat(43)
    const invitation = { joinCode: '0123-4567', invitationUrl: origin + '/join#' + token }
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(invitation))
    vi.stubGlobal('location', { origin })
    vi.stubGlobal('fetch', fetch)
    const controller = new AbortController()

    await expect(readRoomInvitation(first, 'room/id', controller.signal)).resolves.toEqual(invitation)
    expect(fetch).toHaveBeenCalledWith('/api/rooms/room%2Fid/invitation', expect.objectContaining({ method: 'GET' }))
    controller.abort()
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true)

    for (const suffix of ['?token=' + token, '?token=demo#' + token]) {
      fetch.mockResolvedValueOnce(Response.json({ ...invitation, invitationUrl: origin + '/join' + suffix }))
      await expect(readRoomInvitation(first, second)).rejects.toMatchObject({ code: 'invalid_response' })
    }
  })

  it('issues one guest-bound invitation for the selected profile and validates its credential', async () => {
    const origin = 'https://splitparty.test'
    const token = 'p'.repeat(43)
    const fragment = '#profile-' + token
    const receipt = { invitationUrl: origin + '/join' + fragment }
    const participantId = 'e3d96a76-c9da-40b0-bf42-b8a832111f02'
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(receipt, { status: 201 }))
    vi.stubGlobal('location', { origin })
    vi.stubGlobal('fetch', fetch)
    const issue = () => issueProfileInvitation(first, { roomId: 'room/id', participantId })

    await expect(issue()).resolves.toEqual(receipt)
    expect(fetch).toHaveBeenCalledWith('/api/rooms/room%2Fid/profile-invitation', expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({ 'X-Expected-Guest-Id': first }),
      body: JSON.stringify({ participantId }),
    }))

    const invalid = [
      origin + '/join#' + token, origin + '/join#profile-short', origin + '/join?lang=uk' + fragment,
      origin + '/connect' + fragment, 'https://other.test/join' + fragment, 'https://user@splitparty.test/join' + fragment,
    ]
    for (const invitationUrl of invalid) {
      fetch.mockResolvedValueOnce(Response.json({ invitationUrl }, { status: 201 }))
      await expect(issue()).rejects.toMatchObject({ status: 201, code: 'invalid_response' })
    }
    expect(fetch).toHaveBeenCalledTimes(1 + invalid.length)
  })

  it.each([false, true])('requires the requested room and a claimed viewer on details reads (counts=%s)', async includeFinalizedCount => {
    const participantId = 'e3d96a76-c9da-40b0-bf42-b8a832111f02'
    const room = { id: second, name: 'Room', createdAt: 1, closedAt: null, participantId, isOrganizer: true }
    const participants = [{ id: participantId, displayName: 'Owner', claimed: true }]
    const details = { room, participants, ...(includeFinalizedCount && { finalizedCount: 0 }) }
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(details))
    vi.stubGlobal('fetch', fetch)
    const read = () => readRoomDetails({ guest: first, roomId: second, includeFinalizedCount })

    await expect(read()).resolves.toEqual(details)
    for (const invalid of [
      { room: { ...room, id: first } },
      { participants: [] },
      { participants: [{ ...participants[0], claimed: false }] },
      { participants: [{ ...participants[0], membershipState: 'left' }] },
      { participants: [{ ...participants[0], membershipState: 'kicked' }] },
    ]) {
      fetch.mockResolvedValueOnce(Response.json({ ...details, ...invalid }))
      await expect(read()).rejects.toMatchObject({ status: 200, code: 'invalid_response' })
    }
  })

  it('sends only the ID-ordered free-profile permissions and accepts an authoritative roster replacement', async () => {
    const viewer = 'deef8f56-b417-4e8b-9a1e-a3b855e1f931'
    const room = {id:first, name:'Room', createdAt:1, closedAt:null, participantId:viewer, isOrganizer:true, membershipVersion:0}
    const participants = [
      {id:second,displayName:'Later ID',claimed:false,canRemove:true},
      {id:viewer,displayName:'Owner',claimed:true,canRemove:false},
      {id:first,displayName:'Earlier ID',claimed:false,canRemove:false},
    ]
    const fresh = participants.map(person => ({...person, canRemove:false}))
    const fetch = vi.fn().mockResolvedValueOnce(financialResponse({details:{room,participants:fresh}, expenses:[],
      syncRevision:4, expenseUsage:{edits:0,additions:0}, finalizedCount:0}))
    vi.stubGlobal('fetch',fetch)
    const previous = { room, participants, pending: [], syncRevision: 3, finalizedCount: 0 }
    const result = await readRoomOverview({ guest: first, roomId: first, previous })
    expect(fetch).toHaveBeenCalledWith(`/api/rooms/${first}/expenses?include=active&since=3&free=01`,expect.anything())
    expect(result.participants).toEqual(fresh)
    expect(participants[0].id).toBe(second)
  })

  it('reads legacy usage independently of write quotas but rejects inconsistent snapshots', async () => {
    const room = { id:first, name:'Legacy', createdAt:1, closedAt:null, participantId:second, isOrganizer:true }
    const participants = [{ id:second, displayName:'Owner', claimed:true }]
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const overview = (finalizedCount: number, additions: number, edits: number) => {
      fetch.mockResolvedValueOnce(financialResponse({ details:{ room, participants }, expenses:[], finalizedCount,
        expenseUsage:{ additions, edits } }))
      return readRoomOverview({ guest: first, roomId: first })
    }
    for (const count of [50, 51, 100, 150]) {
      await expect(overview(count, count, 0)).resolves.toMatchObject({ finalizedCount:count })
    }
    await expect(overview(1, 175, 201)).resolves.toMatchObject({ expenseUsage:{ additions:175, edits:201 } })
    for (const [count, additions, edits] of [
      [151,151,0], [51,50,0], [1,1,-1], [1,1.5,0], [1,1,0.5], [1,2 ** 53,0], [1,1,2 ** 53],
    ]) {
      await expect(overview(count, additions, edits)).rejects.toMatchObject({ code:'invalid_response' })
    }
  })

  it('refreshes legacy rooms with more than 15 free profiles without an oversized hint', async () => {
    const room = { id:first, name:'Legacy', createdAt:1, closedAt:null, participantId:second, isOrganizer:true, membershipVersion:0 }
    const free = Array.from({length:16}, (_, index) => ({
      id:'00000000-0000-4000-8000-' + String(index).padStart(12, '0'),
      displayName:'Guest ' + index, claimed:false, canRemove:true,
    }))
    const participants = [{id:second, displayName:'Owner', claimed:true, canRemove:false}, ...free]
    const fetch = vi.fn().mockResolvedValueOnce(financialResponse({
      details:{room,participants}, expenses:[], syncRevision:4, finalizedCount:0,
    }))
    vi.stubGlobal('fetch', fetch)
    const previous = {room,participants,pending:[],syncRevision:3,finalizedCount:0}
    const current = await readRoomOverview({ guest: first, roomId: first, previous })
    expect(fetch).toHaveBeenCalledWith(`/api/rooms/${first}/expenses?include=active&since=3`, expect.anything())
    expect(current.participants).toEqual(participants)
    expect(current.syncRevision).toBe(4)
  })


  it('carries personal results with the same viewer and roster across conditional overviews', async () => {
    const room = { id:first, name:'Room', createdAt:1, closedAt:null, participantId:second, isOrganizer:true,
      membershipVersion:0, rosterVersion:2 }
    const participants = [{ id:second, displayName:'Owner', claimed:true, canRemove:false }]
    const base = { details:{room,participants}, expenses:[], syncRevision:3, finalizedCount:0 }
    const metadata = { room:{id:first, name:room.name, closedAt:null}, participantId:second, rosterVersion:2,
      pendingInvolvement:false, revision:5 }
    const personal = { ...metadata, pairs:[], hasFinalized:false }
    const fetch = vi.fn().mockResolvedValueOnce(financialResponse({ ...base, personal }))
    vi.stubGlobal('fetch', fetch)
    const previous = await readRoomOverview({ guest: first, roomId: first, includePersonal: true })
    expect(previous.personal).toEqual(personal)
    expect(fetch.mock.calls[0][0]).toBe(`/api/rooms/${first}/expenses?include=active&personal=1`)

    const change = { baseRevision:3, syncRevision:3, viewer:second, membershipVersion:0, change:null }
    fetch.mockResolvedValueOnce(financialResponse({ ...change, personal:{ ...metadata, pairs:null, hasFinalized:null } }))
    expect((await readRoomOverview({ guest: first, roomId: first, previous, includePersonal: true })).personal).toEqual(personal)
    expect(fetch.mock.calls[1][0]).toContain(`&knownCalculation=${second}.5.2&since=3`)

    // A delta for another membership must fall back without recording activity twice.
    fetch.mockResolvedValueOnce(financialResponse({ ...change, membershipVersion:1, personal }))
      .mockResolvedValueOnce(financialResponse({ ...base, syncRevision:4, personal }))
    const refreshed = await readRoomOverview({ guest: first, roomId: first, previous, includePersonal: true, activity: true })
    expect(refreshed.syncRevision).toBe(4)
    expect(fetch.mock.calls[2][1].headers['X-Session-Activity']).toBe('explicit')
    expect(fetch.mock.calls[3][0]).toBe(`/api/rooms/${first}/expenses?include=active&personal=1&knownCalculation=${second}.5.2`)
    expect(fetch.mock.calls[3][1].headers).not.toHaveProperty('X-Session-Activity')

    for (const invalid of [{ ...personal, participantId:first }, { ...personal, rosterVersion:1 },
      { ...personal, revision:4 }, undefined]) {
      fetch.mockResolvedValueOnce(financialResponse({ ...change, personal:invalid }))
      await expect(readRoomOverview({ guest: first, roomId: first, previous, includePersonal: true })).rejects.toMatchObject({ code:'invalid_response' })
    }
    fetch.mockResolvedValueOnce(financialResponse({ ...base, personal }))
    expect((await readRoomOverview({ guest: first, roomId: first, previous })).personal).toBeUndefined()
    expect(fetch.mock.calls.at(-1)?.[0]).not.toMatch(/personal|knownCalculation/)
  })

  it('honors duplicate detail only for the exact normalized name and eligible profile shape', async () => {
    const profile = { displayName: 'Максим', claimed: false, id: first }
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    for (const invalid of [{ ...profile, guestId: second }, { ...profile, claimed: true }, { ...profile, displayName: 'Мая' }]) {
      fetch.mockResolvedValueOnce(Response.json({ error: { code: 'name_taken', profile: invalid } }, { status: 409 }))
      await expect(joinRoom(first, { code: '0000-0000' }, { displayName: 'МАКСИМ' }))
        .rejects.toMatchObject({ code: 'name_taken', nameConflict: undefined })
    }
    fetch.mockResolvedValueOnce(Response.json({ error: { code: 'name_taken', profile } }, { status: 409 }))
    await expect(joinRoom(first, { code: '0000-0000' }, { displayName: 'МАКСИМ' })).rejects.toMatchObject({ nameConflict: profile })
  })

  it('supports empty success responses and rejects unexpected payloads', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } }))
    vi.stubGlobal('fetch', fetch)
    await expect(request('/api/example', (value): value is undefined => value === undefined)).resolves.toBeUndefined()
    await expect(identityApi.session()).rejects.toMatchObject({ status: 200, code: 'invalid_response' })
  })

  it('preserves error codes, status and Retry-After and never retries a write', async () => {
    const start = Date.now()
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ error: { code: 'room_code_rate_limited' } },
      { status: 429, headers: { 'Retry-After': '12' } }))
      .mockRejectedValueOnce(new TypeError('network'))
    vi.stubGlobal('fetch', fetch)
    const error = await previewInvitation(first, { code: '0000-0000' }).catch((error: ApiError) => error)
    expect(error).toMatchObject({ status: 429, code: 'room_code_rate_limited' })
    expect(error).toHaveProperty('retryAt', expect.any(Number))
    if (error instanceof ApiError) expect(error.retryAt).toBeGreaterThanOrEqual(start + 12_000)
    await expect(identityApi.createSession()).rejects.toMatchObject({ status: 0, code: 'network_failure' })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('sends the expected guest on every room-scoped request and keeps it off session routes', async () => {
    const fetch = vi.fn(async () => Response.json({ error: { code: 'identity_changed' } }, { status: 409 }))
    vi.stubGlobal('fetch', fetch)
    const credential = { code: '0000-0000' }
    const fields = { description: 'Train', amount: 101, payerId: first, consumerIds: [second] }
    const operations = [
      () => listRooms(first), () => readRoomDetails({ guest: first, roomId: second }), () => readRoomInvitation(first, second),
      () => createRoom(first, { name: 'Trip', displayName: 'Organizer' }), () => previewInvitation(first, credential),
      () => joinRoom(first, credential, { participantId: second }),
      () => addParticipant(first, { roomId: second, displayName: 'Guest' }),
      () => identityApi.issueAccess(first, 'transfer'), () => identityApi.accessOptions(first),
      // Only external clients use this route. Keep its guest header covered without shipping a UI method.
      () => request('/api/profile-access', (value): value is undefined => value === undefined,
        { guest: first, method: 'DELETE', body: { credentialId: null } }),
      () => readExpenses(first, second), () => readExpense({ guest: first, roomId: second, expenseId: first }),
      () => createExpense({
        guest: first, roomId: second,
        attempt: { input: fields, participantId: first, operationId: second, membershipVersion: 0, rosterVersion: 1 },
      }),
      () => editExpense({ guest: first, roomId: second, id: first, fields, expectedRevision: 2 }),
      () => deleteExpense({ guest: first, roomId: second, id: first, expectedRevision: 2 }),
      () => request(`/api/rooms/${second}/settlements/pending`, record, { guest: first }),
      () => request(`/api/rooms/${second}/settlements`, record, { guest: first }),
      () => readSettlementRound({ guest: first, roomId: second, roundId: first }),
      () => previewSettlement({ guest: first, roomId: second, selection: [{ expenseId: first, expectedRevision: 1 }] }),
      () => finalizeSettlement({ guest: first, roomId: second, selection: [{ expenseId: first, expectedRevision: 1 }], participantId: first }),
      () => readCalculation({ guest: first, room: second }), () => readRoomAllowance(first),
      () => deleteRoom(first, second), () => readDeletionState(first, second),
    ]
    for (const operation of operations) {
      await expect(operation()).rejects.toMatchObject({ status: 409, code: 'identity_changed' })
      expect(fetch).toHaveBeenLastCalledWith(expect.stringMatching(/^\/api\//), expect.objectContaining({
        credentials: 'same-origin', headers: expect.objectContaining({ 'X-Expected-Guest-Id': first }),
      }))
    }
    await expect(identityApi.session()).rejects.toBeInstanceOf(ApiError)
    expect(fetch).toHaveBeenLastCalledWith('/api/session', expect.objectContaining({ headers: { Accept: 'application/json' } }))
    await expect(identityApi.redeemAccess('example', { kind: 'anonymous' })).rejects.toBeInstanceOf(ApiError)
    expect(fetch).toHaveBeenLastCalledWith('/api/profile-access/redeem', expect.objectContaining({
      method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    }))
  })

  it('accepts coherent calculation data and refuses another viewer or inconsistent pair amounts', async () => {
    const calculation = { room:{id:second,name:'Trip',closedAt:null}, participantId:first,revision:1,
      pendingInvolvement:false,hasFinalized:true,pairs:[{peer:{id:second,name:'Guest'},outgoing:51,incoming:0,
        contributions:[{id:second,description:'Train',allocationPolicy:'payer_remainder_v1',direction:'outgoing',amount:51}]}] }
    const fetch = vi.fn()
      .mockResolvedValueOnce(financialResponse(calculation))
      .mockResolvedValueOnce(financialResponse({...calculation,participantId:second}))
      .mockResolvedValueOnce(financialResponse({...calculation,pairs:[{...calculation.pairs[0],outgoing:52}]}))
    vi.stubGlobal('fetch',fetch)
    await expect(readCalculation({ guest: first, room: second, viewer: first })).resolves.toEqual(calculation)
    await expect(readCalculation({ guest: first, room: second, viewer: first })).rejects.toMatchObject({code:'invalid_response'})
    await expect(readCalculation({ guest: first, room: second, viewer: first })).rejects.toMatchObject({code:'invalid_response'})
  })

  it('preserves expense revision and lifecycle and rejects wrong room, record or allocation inputs', async () => {
    const fields = { description: 'Coffee', amount: 101, payerId: first, consumerIds: [second] }
    const expense = { allocationPolicy: 'legacy_id_v1', ...fields, id: first, roomId: second, createdByParticipantId: first,
      revision: 3, createdAt: 1, updatedAt: 2, deletedAt: null, settlementRoundId: null }
    const tombstone = { id: first, roomId: second, revision: 4, deletedAt: 2 }
    const fetch = vi.fn().mockResolvedValueOnce(financialResponse({ expense }))
      .mockResolvedValueOnce(financialResponse({ expenses: [{ ...expense, roomId: first }] }))
      .mockResolvedValueOnce(financialResponse({ expense: { ...expense, id: second } }))
      .mockResolvedValueOnce(financialResponse({ expense: { ...expense, consumerIds: [second, second] } }))
      .mockResolvedValueOnce(financialResponse({ expense: tombstone }))
      .mockResolvedValueOnce(financialResponse({ expense: tombstone }))
    vi.stubGlobal('fetch', fetch)
    await expect(editExpense({ guest: first, roomId: second, id: first, fields, expectedRevision: 2 })).resolves.toEqual({ expense })
    expect(fetch).toHaveBeenLastCalledWith(`/api/rooms/${second}/expenses/${first}`, expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ ...fields, expectedRevision: 2 }),
    }))
    await expect(readExpenses(first, second)).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(readExpense({ guest: first, roomId: second, expenseId: first })).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(readExpense({ guest: first, roomId: second, expenseId: first })).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(deleteExpense({ guest: first, roomId: second, id: first, expectedRevision: 3 })).resolves.toEqual({ expense: tombstone })
    await expect(readExpense({ guest: first, roomId: second, expenseId: first })).resolves.toEqual({ expense: tombstone })
  })

  it('requires the exact preview selection and validates immutable round inputs', async () => {
    const selection = [{ expenseId: first, expectedRevision: 3 }]
    const balances = [{ participantId: first, balance: 101 }, { participantId: second, balance: -101 }]
    const round = { id: second, roomId: first, sequence: 1, finalizedByParticipantId: first, finalizedAt: 4, expenseCount: 1 }
    const expense = { allocationPolicy: 'legacy_id_v1', id: first, roomId: first, description: 'Dinner', amount: 101, payerId: first, consumerIds: [second],
      createdByParticipantId: first, revision: 3, createdAt: 1, updatedAt: 2, deletedAt: null, settlementRoundId: second }
    const detail = { round, selection, expenses: [expense], balances,
      audit: { action: 'round_finalized', actorParticipantId: first, occurredAt: 4 } }
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(financialResponse({ selection: [{ ...selection[0], expectedRevision: 4 }], balances }))
      .mockResolvedValueOnce(financialResponse({ selection, balances: [{ participantId: first, balance: 1 }] }))
      .mockResolvedValueOnce(financialResponse(detail))
      .mockResolvedValueOnce(financialResponse({ ...detail, expenses: [{ ...expense, settlementRoundId: null }] }))
      .mockResolvedValueOnce(financialResponse({ round: { ...round, roomId: second } })))
    await expect(previewSettlement({ guest: first, roomId: first, selection })).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(previewSettlement({ guest: first, roomId: first, selection })).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(readSettlementRound({ guest: first, roomId: first, roundId: second })).resolves.toEqual(detail)
    await expect(readSettlementRound({ guest: first, roomId: first, roundId: second })).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(finalizeSettlement({ guest: first, roomId: first, selection, participantId: first })).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('fails closed on financial protocol and inconsistent policy, including round details whose amounts still balance', async () => {
    const id = 'cf98758a-8a08-46f0-992c-09a10e05ab70'
    const expense = { id, allocationPolicy: 'payer_remainder_v1', roomId: first, description: 'Coffee',
      amount: 101, payerId: first, consumerIds: [first, second], createdByParticipantId: first, revision: 1,
      createdAt: 1, updatedAt: 1, deletedAt: null, settlementRoundId: null }
    const selection = [{ expenseId: id, expectedRevision: 1 }]
    const round = { id: second, roomId: first, sequence: 1, finalizedByParticipantId: first, finalizedAt: 2, expenseCount: 1 }
    const exact = [{ participantId: first, balance: 50 }, { participantId: second, balance: -50 }]
    const detail = { round, selection, expenses: [{ ...expense, settlementRoundId: second }], balances: exact,
      audit: { action: 'round_finalized', actorParticipantId: first, occurredAt: 2 } }
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ expenses: [expense] }))
      .mockResolvedValueOnce(financialResponse({ expenses: [expense] }))
      .mockResolvedValueOnce(financialResponse({ expenses: [{ ...expense, allocationPolicy: undefined }] }))
      .mockResolvedValueOnce(financialResponse({ expenses: [{ ...expense, allocationPolicy: 'unknown' }] }))
      .mockResolvedValueOnce(financialResponse({ expense: { ...expense, allocationPolicy: 'legacy_id_v1', revision: 2 } }))
      .mockResolvedValueOnce(financialResponse({ ...detail, expenses: [{ ...detail.expenses[0], allocationPolicy: 'legacy_id_v1' }] }))
      .mockResolvedValueOnce(financialResponse({ ...detail, balances: [{ participantId: first, balance: 51 }, { participantId: second, balance: -51 }] }))
      .mockResolvedValueOnce(financialResponse(detail))
    vi.stubGlobal('fetch', fetch)
    const incompatibility = await readExpenses(first, first).catch((error: unknown) => error)
    expect(incompatibility).toMatchObject({ code: 'invalid_financial_protocol' })
    expect(isAmbiguousWrite(incompatibility)).toBe(true)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect((await readExpenses(first, first)).expenses[0]).toEqual(expense)
    expect(fetch).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({
      headers: expect.objectContaining({ 'X-SplitParty-Finance': 'expense-allocation-v4' }),
    }))
    await expect(request(`/api/rooms/${first}/settlements/pending`, (value): value is { expenses: RoomExpense[] } =>
      record(value) && pendingExpenses(value.expenses, first) && checkAndRememberPolicies(value.expenses), { guest: first })).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(readExpenses(first, first)).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(readExpense({ guest: first, roomId: first, expenseId: id })).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(readSettlementRound({ guest: first, roomId: first, roundId: second })).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(readSettlementRound({ guest: first, roomId: first, roundId: second })).rejects.toMatchObject({ code: 'invalid_response' })
    const accepted = await readSettlementRound({ guest: first, roomId: first, roundId: second })
    expect(matchesExpenseBalances(accepted.expenses, [...exact].reverse())).toBe(true)
    expect(matchesExpenseBalances(accepted.expenses, [{ participantId: first, balance: 51 }, { participantId: second, balance: -51 }])).toBe(false)
  })
})

it.each(['kick', 'grant', 'revoke', 'leave'] as const)('binds %s to the reviewed participant without replay', async action => {
  const subjectId = 'e3d96a76-c9da-40b0-bf42-b8a832111f02'
  const actorId = 'deef8f56-b417-4e8b-9a1e-a3b855e1f931'
  const participantId = action === 'leave' ? actorId : subjectId
  const versions = { actorVersion: 2, rosterVersion: 7 }
  const body = action === 'leave' ? { action, ...versions } : { action, ...versions, subjectId, subjectVersion: 4 }
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ participantId }))
  vi.stubGlobal('fetch', fetch)
  const headers = expect.objectContaining({ 'X-Expected-Guest-Id': first })
  const send = () => changeMembership(first, action === 'leave'
    ? { roomId: second, action, ...versions, actorId }
    : { roomId: second, action, ...versions, subjectId, subjectVersion: 4 })

  await expect(send()).resolves.toEqual({ participantId })
  for (const wrong of [action === 'leave' ? subjectId : actorId, 'invalid']) {
    fetch.mockResolvedValueOnce(Response.json({ participantId: wrong }))
    await expect(send()).rejects.toMatchObject({ status: 200, code: 'invalid_response' })
  }
  expect(fetch).toHaveBeenCalledTimes(3)
  expect(fetch).toHaveBeenCalledWith('/api/rooms/' + second + '/membership',
    expect.objectContaining({ method: 'POST', headers, body: JSON.stringify(body) }))
})

it('binds free profile writes to the selected room, versions and receipt', async () => {
  const participantId = 'e3d96a76-c9da-40b0-bf42-b8a832111f02'
  const displayName = 'Тарас'
  const added = { id: participantId, displayName, claimed: false }
  const renamed = { participantId, displayName }
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const headers = expect.objectContaining({ 'X-Expected-Guest-Id': first })
  const add = () => addParticipant(first, { roomId: second, displayName, membershipVersion: 3 })
  const rename = () => renameProfile(first, { roomId: second, participantId, actorVersion: 3, rosterVersion: 7, displayName })

  fetch.mockResolvedValueOnce(Response.json(added, { status: 201 }))
  await expect(add()).resolves.toEqual(added)
  expect(fetch).toHaveBeenLastCalledWith('/api/rooms/' + second + '/participants', expect.objectContaining({
    method: 'POST', headers, body: JSON.stringify({ displayName, membershipVersion: 3 }),
  }))
  fetch.mockResolvedValueOnce(Response.json({ ...added, claimed: true }, { status: 201 }))
  await expect(add()).rejects.toMatchObject({ status: 201, code: 'invalid_response' })

  fetch.mockResolvedValueOnce(Response.json(renamed))
  await expect(rename()).resolves.toEqual(renamed)
  expect(fetch).toHaveBeenLastCalledWith('/api/rooms/' + second + '/rename-profile', expect.objectContaining({
    method: 'POST', headers, body: JSON.stringify({ participantId, actorVersion: 3, rosterVersion: 7, displayName }),
  }))
  for (const mismatch of [{ participantId: first }, { displayName: 'Іван' }]) {
    fetch.mockResolvedValueOnce(Response.json({ ...renamed, ...mismatch }))
    await expect(rename()).rejects.toMatchObject({ status: 200, code: 'invalid_response' })
  }
  expect(fetch).toHaveBeenCalledTimes(5)
})

it('keeps scoped free-profile hints for successful and ambiguous overlapping mutations only', async () => {
  const body = { participantId: first, displayName: 'Олена' }
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(body))
    .mockResolvedValueOnce(Response.json({ error: { code: 'no_access' } }, { status: 403 }))
    .mockRejectedValueOnce(new TypeError('connection lost'))
    .mockResolvedValueOnce(Response.json({ error: { code: 'no_access' } }, { status: 403 }))
  vi.stubGlobal('fetch', fetch)
  const target = { roomId: second, participantId: first, actorVersion: 1, rosterVersion: 1 }
  const accepted = renameProfile(first, { ...target, displayName: body.displayName })
  const denied = renameProfile(first, { ...target, displayName: body.displayName })
  await expect(accepted).resolves.toEqual(body)
  await expect(denied).rejects.toMatchObject({ status: 403 })
  expect(recentlyChangedFreeProfile(first, second, ['rename', first, body.displayName])).toBe(true)
  expect(recentlyChangedFreeProfile(second, second, ['rename', first, body.displayName])).toBe(false)
  expect(recentlyChangedFreeProfile(first, second, ['rename', first, 'Інше ім’я'])).toBe(false)
  await expect(removeProfile(first, target)).rejects.toMatchObject({ status: 0 })
  await expect(removeProfile(first, { ...target, participantId: second })).rejects.toMatchObject({ status: 403 })
  expect(recentlyChangedFreeProfile(first, second, ['remove', first])).toBe(true)
  expect(recentlyChangedFreeProfile(first, second, ['remove', second])).toBe(false)
})
