import { QueryClient } from '@tanstack/react-query'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError, appendInvitationPage, isAmbiguousWrite, localizedInvitationUrl, matchesExpenseBalances, recentlyChangedFreeProfile, request } from './api'
import { expenseKey, expensesKey, makeGuestSession, roomKey, roomsKey } from './guest-session'
import { createRoom } from './rooms/api/create-room'

const financialResponse = (body: unknown) => Response.json(body, { headers: { 'X-SplitParty-Finance': 'expense-allocation-v4' } })

const first = '56c780fb-7d23-4b7f-8983-cd4f011da698'
const second = 'c3bb0848-fa31-4f67-abc4-40aac333c3f7'
const missing = new ApiError(401, 'session_required')
afterEach(() => vi.unstubAllGlobals())

describe('same-origin API', () => {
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

  it('accepts only exact mode-specific credential URLs and read-only status payloads', async () => {
    const origin = 'https://splitparty.test'
    const fragment = '#' + 'A'.repeat(43)
    const credential = { purpose: 'connect', url: origin + '/connect' + fragment, expiresAt: 10, credentialId: second }
    const fetch = vi.fn()
    vi.stubGlobal('location', { origin })
    vi.stubGlobal('fetch', fetch)
    fetch.mockResolvedValueOnce(Response.json(credential))
    await expect(api.issueAccess(first, 'connect')).resolves.toEqual(credential)
    for (const url of [origin + '/recover' + fragment, 'https://other.test/connect' + fragment,
      origin + '/connect?token=example' + fragment]) {
      fetch.mockResolvedValueOnce(Response.json({ ...credential, url }))
      await expect(api.issueAccess(first, 'connect')).rejects.toMatchObject({ code: 'invalid_response' })
    }
    fetch.mockResolvedValueOnce(Response.json({ state: 'consumed' }))
    const signal = new AbortController().signal
    await expect(api.accessStatus(first, second, signal)).resolves.toEqual({ state: 'consumed' })
    expect(fetch).toHaveBeenLastCalledWith('/api/profile-access/status', expect.objectContaining({
      method: 'GET', body: undefined, headers: { Accept: 'application/json', 'X-Expected-Guest-Id': first,
        'X-Profile-Access-Credential-Id': second },
    }))
    fetch.mockResolvedValueOnce(Response.json({ state: 'consumed', guestId: first }))
    await expect(api.accessStatus(first, second, signal)).rejects.toMatchObject({ code: 'invalid_response' })
    fetch.mockResolvedValueOnce(Response.json({ purpose: 'connect', receiver: { kind: 'anonymous', guestId: second } }))
    await expect(api.accessPreview(fragment.slice(1), signal)).rejects.toMatchObject({ code: 'invalid_response' })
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
    const result = await api.roomOverview(first,first,undefined,{room,participants,pending:[],syncRevision:3,finalizedCount:0})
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
      return api.roomOverview(first, first)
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
    const current = await api.roomOverview(first, first, undefined, previous)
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
    const previous = await api.roomOverview(first, first, undefined, undefined, true)
    expect(previous.personal).toEqual(personal)
    expect(fetch.mock.calls[0][0]).toBe(`/api/rooms/${first}/expenses?include=active&personal=1`)

    const change = { baseRevision:3, syncRevision:3, viewer:second, membershipVersion:0, change:null }
    fetch.mockResolvedValueOnce(financialResponse({ ...change, personal:{ ...metadata, pairs:null, hasFinalized:null } }))
    expect((await api.roomOverview(first, first, undefined, previous, true)).personal).toEqual(personal)
    expect(fetch.mock.calls[1][0]).toContain(`&knownCalculation=${second}.5.2&since=3`)

    for (const invalid of [{ ...personal, participantId:first }, { ...personal, rosterVersion:1 },
      { ...personal, revision:4 }, undefined]) {
      fetch.mockResolvedValueOnce(financialResponse({ ...change, personal:invalid }))
      await expect(api.roomOverview(first, first, undefined, previous, true)).rejects.toMatchObject({ code:'invalid_response' })
    }
    fetch.mockResolvedValueOnce(financialResponse({ ...base, personal }))
    expect((await api.roomOverview(first, first, undefined, previous)).personal).toBeUndefined()
    expect(fetch.mock.calls.at(-1)?.[0]).not.toMatch(/personal|knownCalculation/)
  })

  it('validates the exact guest in a read-only session status response', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ guestId: first }))
      .mockResolvedValueOnce(Response.json({ guestId: second }))
      .mockResolvedValueOnce(Response.json({ guestId: first, credential: 'extra' }))
    vi.stubGlobal('fetch', fetch)
    const signal = new AbortController().signal
    await expect(api.sessionStatus(first, signal)).resolves.toEqual({ guestId: first })
    expect(fetch).toHaveBeenCalledWith('/api/session/status', expect.objectContaining({
      method: 'GET', body: undefined, cache: 'no-store', headers: { Accept: 'application/json', 'X-Expected-Guest-Id': first },
    }))
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(api.sessionStatus(first, signal)).rejects.toMatchObject({ code: 'invalid_response' })
    }
  })
  it('validates bounded invitation previews and rejects duplicate or mis-scoped continuation rows', async () => {
    const room = { id: first, name: 'Карпати' }
    const header = { room, participantCount: 52, claimedCount: 51 }
    const claimedDisplayNames = Array.from({ length: 50 }, (_, index) => 'Учасник ' + index)
    const snapshot = { ...header, claimedDisplayNames, unclaimedParticipants: [{ id: second, displayName: 'Іра' }] }
    const credential = { code: '0000-0000' }
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    fetch.mockResolvedValueOnce(Response.json(snapshot))
    const verified = await api.preview(first, credential)
    expect(verified).toEqual(snapshot)
    for (const invalid of [
      { ...snapshot, guestId: second }, { ...snapshot, claimedCount: 53 },
      { ...snapshot, claimedDisplayNames: ['ІРА', ...claimedDisplayNames.slice(1)] },
      { ...snapshot, unclaimedParticipants: [{ id: second, displayName: 'Іра', claimed: false }] },
    ]) {
      fetch.mockResolvedValueOnce(Response.json(invalid))
      await expect(api.preview(first, credential)).rejects.toMatchObject({ code: 'invalid_response' })
    }
    const page = { group: 'claimed', offset: 50, participantCount: 52, claimedCount: 51 } as const
    const next = { ...header, ...page, claimedDisplayNames: ['Максим'] }
    fetch.mockResolvedValueOnce(Response.json(next))
    const continued = await api.previewPage(first, credential, page, room, new AbortController().signal)
    expect(appendInvitationPage(verified, continued).claimedDisplayNames.at(-1)).toBe('Максим')
    expect(() => appendInvitationPage(verified, { ...next, claimedDisplayNames: ['ІРА'] })).toThrow('invalid_response')
    for (const invalid of [{ ...next, room: { ...room, id: second } }, { ...next, offset: 51 },
      { ...next, claimedDisplayNames: [] }, { ...next, unclaimedParticipants: [] }]) {
      fetch.mockResolvedValueOnce(Response.json(invalid))
      await expect(api.previewPage(first, credential, page, room, new AbortController().signal))
        .rejects.toMatchObject({ code: 'invalid_response' })
    }
  })

  it('honors duplicate detail only for the exact normalized name and eligible profile shape', async () => {
    const profile = { displayName: 'Максим', claimed: false, id: first }
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    for (const invalid of [{ ...profile, guestId: second }, { ...profile, claimed: true }, { ...profile, displayName: 'Мая' }]) {
      fetch.mockResolvedValueOnce(Response.json({ error: { code: 'name_taken', profile: invalid } }, { status: 409 }))
      await expect(api.join(first, { code: '0000-0000' }, { displayName: 'МАКСИМ' }))
        .rejects.toMatchObject({ code: 'name_taken', nameConflict: undefined })
    }
    fetch.mockResolvedValueOnce(Response.json({ error: { code: 'name_taken', profile } }, { status: 409 }))
    await expect(api.join(first, { code: '0000-0000' }, { displayName: 'МАКСИМ' })).rejects.toMatchObject({ nameConflict: profile })
  })

  it('validates session responses and sends a cancellable credentialed read', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ guestId: first }))
      .mockResolvedValueOnce(Response.json({ guestId: 'invalid' }))
    vi.stubGlobal('fetch', fetch)
    await expect(api.session(new AbortController().signal)).resolves.toEqual({ guestId: first })
    expect(fetch).toHaveBeenCalledWith('/api/session', expect.objectContaining({
      credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: expect.any(AbortSignal),
    }))
    await expect(api.session()).rejects.toMatchObject({ status: 200, code: 'invalid_response' })
  })

  it('supports empty success responses and rejects unexpected payloads', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response('<html></html>', { headers: { 'Content-Type': 'text/html' } }))
    vi.stubGlobal('fetch', fetch)
    await expect(request('/api/example', (value): value is undefined => value === undefined)).resolves.toBeUndefined()
    await expect(api.session()).rejects.toMatchObject({ status: 200, code: 'invalid_response' })
  })

  it('preserves error codes, status and Retry-After and never retries a write', async () => {
    const start = Date.now()
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ error: { code: 'room_code_rate_limited' } },
      { status: 429, headers: { 'Retry-After': '12' } }))
      .mockRejectedValueOnce(new TypeError('network'))
    vi.stubGlobal('fetch', fetch)
    const error = await api.preview(first, { code: '0000-0000' }).catch((error: ApiError) => error)
    expect(error).toMatchObject({ status: 429, code: 'room_code_rate_limited' })
    expect(error).toHaveProperty('retryAt', expect.any(Number))
    if (error instanceof ApiError) expect(error.retryAt).toBeGreaterThanOrEqual(start + 12_000)
    await expect(api.createSession()).rejects.toMatchObject({ status: 0, code: 'network_failure' })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('sends the expected guest on every room-scoped request and keeps it off session routes', async () => {
    const fetch = vi.fn(async () => Response.json({ error: { code: 'identity_changed' } }, { status: 409 }))
    vi.stubGlobal('fetch', fetch)
    const credential = { code: '0000-0000' }
    const fields = { description: 'Train', amount: 101, payerId: first, consumerIds: [second] }
    const operations = [
      () => api.rooms(first), () => api.room(first, second), () => api.invitation(first, second),
      () => createRoom(first, { name: 'Trip', displayName: 'Organizer' }), () => api.preview(first, credential),
      () => api.join(first, credential, { participantId: second }),
      () => api.addParticipant(first, second, 'Guest'),
      () => api.issueAccess(first, 'transfer'), () => api.revokeAccess(first, null), () => api.accessOptions(first),
      () => api.expenses(first, second), () => api.expense(first, second, first),
      () => api.createExpense(first, second, fields, { participantId:first, operationId:second, membershipVersion:0, rosterVersion:1 }), () => api.editExpense(first, second, first, fields, 2),
      () => api.deleteExpense(first, second, first, 2),
      () => api.pendingSettlement(first, second), () => api.settlementRounds(first, second),
      () => api.settlementRound(first, second, first),
      () => api.previewSettlement(first, second, [{ expenseId: first, expectedRevision: 1 }]),
      () => api.finalizeSettlement(first, second, [{ expenseId: first, expectedRevision: 1 }], first),
      () => api.calculation(first, second), () => api.roomAllowance(first), () => api.deletionState(first, second),
    ]
    for (const operation of operations) {
      await expect(operation()).rejects.toMatchObject({ status: 409, code: 'identity_changed' })
      expect(fetch).toHaveBeenLastCalledWith(expect.stringMatching(/^\/api\//), expect.objectContaining({
        credentials: 'same-origin', headers: expect.objectContaining({ 'X-Expected-Guest-Id': first }),
      }))
    }
    await expect(api.session()).rejects.toBeInstanceOf(ApiError)
    expect(fetch).toHaveBeenLastCalledWith('/api/session', expect.objectContaining({ headers: { Accept: 'application/json' } }))
    await expect(api.redeemAccess('example', { kind: 'anonymous' })).rejects.toBeInstanceOf(ApiError)
    expect(fetch).toHaveBeenLastCalledWith('/api/profile-access/redeem', expect.objectContaining({
      method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    }))
  })

  it('keeps the original v5 key, rejects incompatible or wrong-actor receipts and never falls back', async () => {
    const input = { description: 'Train', amount: 101, payerId:first, consumerIds:[second] }
    const attempt = { participantId: first, operationId: crypto.randomUUID(), membershipVersion: 1, rosterVersion: 4 }
    const expense = { ...input, id:crypto.randomUUID(), roomId:second, createdByParticipantId:first, revision:1, createdAt:1, updatedAt:1,
      deletedAt:null, settlementRoundId:null, allocationPolicy:'payer_remainder_v1' }
    const headers = { 'X-SplitParty-Finance':'expense-create-v5' }
    const fetch = vi.fn()
      .mockResolvedValueOnce(financialResponse({expense}))
      .mockResolvedValueOnce(Response.json({error:{code:'financial_client_update_required'}},{status:409}))
      .mockResolvedValueOnce(Response.json({expense:{...expense,createdByParticipantId:second}},{headers}))
      .mockResolvedValueOnce(Response.json({expense},{headers}))
    vi.stubGlobal('fetch',fetch)
    const save = () => api.createExpense(first,second,input,attempt)
    await expect(save()).rejects.toMatchObject({code:'invalid_financial_protocol'})
    await expect(save()).rejects.toMatchObject({code:'financial_client_update_required'})
    await expect(save()).rejects.toMatchObject({code:'invalid_response'})
    await expect(save()).resolves.toEqual({expense})
    expect(fetch).toHaveBeenCalledTimes(4)
    for (const [,options] of fetch.mock.calls) {
      expect(options.headers).toMatchObject({ ...headers,'Idempotency-Key':attempt.operationId,
        'X-Membership-Version':'1','X-Roster-Version':'4','X-Expected-Guest-Id':first })
      expect(JSON.parse(options.body)).toEqual(input)
    }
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
    await expect(api.calculation(first,second,undefined,first)).resolves.toEqual(calculation)
    await expect(api.calculation(first,second,undefined,first)).rejects.toMatchObject({code:'invalid_response'})
    await expect(api.calculation(first,second,undefined,first)).rejects.toMatchObject({code:'invalid_response'})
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
    await expect(api.editExpense(first, second, first, fields, 2)).resolves.toEqual({ expense })
    expect(fetch).toHaveBeenLastCalledWith(`/api/rooms/${second}/expenses/${first}`, expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ ...fields, expectedRevision: 2 }),
    }))
    await expect(api.expenses(first, second)).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(api.expense(first, second, first)).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(api.expense(first, second, first)).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(api.deleteExpense(first, second, first, 3)).resolves.toEqual({ expense: tombstone })
    await expect(api.expense(first, second, first)).resolves.toEqual({ expense: tombstone })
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
    await expect(api.previewSettlement(first, first, selection)).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(api.previewSettlement(first, first, selection)).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(api.settlementRound(first, first, second)).resolves.toEqual(detail)
    await expect(api.settlementRound(first, first, second)).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(api.finalizeSettlement(first, first, selection, first)).rejects.toMatchObject({ code: 'invalid_response' })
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
    const incompatibility = await api.expenses(first, first).catch((error: unknown) => error)
    expect(incompatibility).toMatchObject({ code: 'invalid_financial_protocol' })
    expect(isAmbiguousWrite(incompatibility)).toBe(true)
    expect(fetch).toHaveBeenCalledTimes(1)
    expect((await api.expenses(first, first)).expenses[0]).toEqual(expense)
    expect(fetch).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({
      headers: expect.objectContaining({ 'X-SplitParty-Finance': 'expense-allocation-v4' }),
    }))
    await expect(api.pendingSettlement(first, first)).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(api.expenses(first, first)).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(api.expense(first, first, id)).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(api.settlementRound(first, first, second)).rejects.toMatchObject({ code: 'invalid_response' })
    await expect(api.settlementRound(first, first, second)).rejects.toMatchObject({ code: 'invalid_response' })
    const accepted = await api.settlementRound(first, first, second)
    expect(matchesExpenseBalances(accepted.expenses, [...exact].reverse())).toBe(true)
    expect(matchesExpenseBalances(accepted.expenses, [{ participantId: first, balance: 51 }, { participantId: second, balance: -51 }])).toBe(false)
  })
})

describe('guest session', () => {
  it('invalidates an unverified retry scope when a browser session is first verified', () => {
    const cache = new QueryClient()
    const session = makeGuestSession(cache)
    const beforeSessionRead = session.feedbackScope(undefined)
    expect(beforeSessionRead()).toBe(true)
    cache.setQueryData(session.options.queryKey, null)
    expect(beforeSessionRead()).toBe(false)
    const anonymous = session.feedbackScope(null)
    cache.setQueryData(session.options.queryKey, first)
    cache.setQueryData(session.options.queryKey, null)
    expect(anonymous()).toBe(false)
  })

  it('invalidates feedback synchronously across A, B, A and same-profile recovery', async () => {
    const cache = new QueryClient()
    const session = makeGuestSession(cache, {
      ...api, session: async () => ({ guestId: first }),
      redeemAccess: async () => ({ guestId: first, purpose: 'transfer' }),
    })
    await session.ensure()
    const old = session.feedbackScope(first)
    expect(old()).toBe(true)
    cache.setQueryData(session.options.queryKey, second)
    expect(old()).toBe(false)
    cache.setQueryData(session.options.queryKey, first)
    expect(old()).toBe(false)
    const beforeRecovery = session.feedbackScope(first)
    const recovery = session.recover('synthetic', { purpose: 'transfer', receiver: { kind: 'anonymous' } })
    expect(beforeRecovery()).toBe(false)
    await expect(recovery).resolves.toMatchObject({ kind: 'recovered', guest: first })
    expect(beforeRecovery()).toBe(false)
    expect(session.feedbackScope(first)()).toBe(true)
  })
  it('restores the current identity without issuing a new one', async () => {
    const createSession = vi.fn()
    const session = makeGuestSession(new QueryClient(), { ...api, session: async () => ({ guestId: first }), createSession })
    await expect(session.ensure()).resolves.toBe(first)
    expect(createSession).not.toHaveBeenCalled()
  })

  it('deduplicates concurrent initialization and never creates on network failure', async () => {
    const createSession = vi.fn(async () => ({ guestId: first }))
    const read = vi.fn().mockRejectedValueOnce(missing).mockRejectedValueOnce(new ApiError(0, 'network_failure'))
    const session = makeGuestSession(new QueryClient(), { ...api, session: read, createSession })
    await expect(Promise.all([session.ensure(), session.ensure(), session.ensure()])).resolves.toEqual([first, first, first])
    expect(createSession).toHaveBeenCalledTimes(1)
    await expect(session.ensure()).rejects.toMatchObject({ code: 'network_failure' })
    expect(createSession).toHaveBeenCalledTimes(1)
  })

  it('discards stale data on a Worker mismatch and preserves other scopes', async () => {
    const read = vi.fn().mockResolvedValueOnce({ guestId: first }).mockResolvedValueOnce({ guestId: second })
    const cache = new QueryClient()
    const session = makeGuestSession(cache, { ...api, session: read })
    await session.ensure()
    cache.setQueryData(roomsKey(first), ['first membership'])
    cache.setQueryData(roomKey(first, 'first room'), 'private roster')
    cache.setQueryData(expensesKey(first, 'first room'), 'old expenses')
    cache.setQueryData(expenseKey(first, 'first room', 'first expense'), 'old detail')
    cache.setQueryData(expensesKey(second, 'second room'), 'other guest expenses')
    cache.setQueryData(roomsKey(second), ['second membership'])
    const operation = vi.fn(async () => { throw new ApiError(409, 'identity_changed') })
    await expect(session.scoped(first, operation)).rejects.toMatchObject({ code: 'identity_changed' })
    expect(operation).toHaveBeenCalledExactlyOnceWith(first)
    expect(read).toHaveBeenCalledTimes(1)
    expect(cache.getQueryData(roomsKey(first))).toBeUndefined()
    expect(cache.getQueryData(roomKey(first, 'first room'))).toBeUndefined()
    expect(cache.getQueryData(expensesKey(first, 'first room'))).toBeUndefined()
    expect(cache.getQueryData(expenseKey(first, 'first room', 'first expense'))).toBeUndefined()
    expect(cache.getQueryData(expensesKey(second, 'second room'))).toBe('other guest expenses')
    expect(cache.getQueryData(roomsKey(second))).toEqual(['second membership'])
    await expect(session.scoped(first, operation)).rejects.toMatchObject({ code: 'identity_changed' })
    expect(operation).toHaveBeenCalledTimes(1)
    await expect(session.ensure()).resolves.toBe(second)
  })

  it('discards old in-flight results when the local session changes before they finish', async () => {
    const read = vi.fn().mockResolvedValueOnce({ guestId: first }).mockResolvedValueOnce({ guestId: second })
    const cache = new QueryClient()
    const session = makeGuestSession(cache, { ...api, session: read })
    await session.ensure()
    await expect(session.scoped(first, async () => {
      await session.ensure()
      return 'old response'
    })).rejects.toMatchObject({ code: 'identity_changed' })
    await expect(session.scoped(second, async (guest) => guest)).resolves.toBe(second)
  })

  it.each([
    { status: 401, code: 'session_required', timing: 'before' },
    { status: 409, code: 'identity_changed', timing: 'before' },
    { status: 401, code: 'session_required', timing: 'during' },
    { status: 409, code: 'identity_changed', timing: 'during' },
  ])('ignores stale status $status when the operation ends $timing cache cancellation', async ({ status, code, timing }) => {
    const cache = new QueryClient()
    const session = makeGuestSession(cache, { ...api, session: async () => ({ guestId: first }) })
    await session.ensure()
    cache.setQueryData(roomsKey(first), ['active room'])
    cache.setQueryData(roomsKey(second), ['unrelated room'])
    const controller = new AbortController()
    let rejectReply: (error: ApiError) => void = () => {}
    let finishCancellation: () => void = () => {}
    let startCancellation: () => void = () => {}
    const reply = new Promise<never>((_, reject) => { rejectReply = reject })
    const cancelled = new Promise<void>((resolve) => { finishCancellation = resolve })
    const cancellationStarted = new Promise<void>((resolve) => { startCancellation = resolve })
    const cancel = vi.spyOn(cache, 'cancelQueries').mockImplementationOnce(() => {
      startCancellation()
      return cancelled
    })
    const onInvalidated = vi.fn()
    const result = session.scoped(first, () => reply, controller.signal, {
      isCurrent: () => true, onInvalidated,
    }).catch((error: unknown) => error)
    if (timing === 'before') controller.abort()
    rejectReply(new ApiError(status, code))
    if (timing === 'during') {
      await cancellationStarted
      controller.abort()
      cache.setQueryData(session.options.queryKey, second)
      finishCancellation()
    }
    expect(await result).toMatchObject({ code })
    expect(cancel).toHaveBeenCalledTimes(timing === 'before' ? 0 : 1)
    expect(onInvalidated).not.toHaveBeenCalled()
    expect(cache.getQueryData(session.options.queryKey)).toBe(timing === 'before' ? first : second)
    expect(cache.getQueryData(roomsKey(first))).toEqual(['active room'])
    expect(cache.getQueryData(roomsKey(second))).toEqual(['unrelated room'])
  })

  it('requires the redeemed guest to match the actual cookie and discards the old cache', async () => {
    const cache = new QueryClient()
    const read = vi.fn().mockResolvedValueOnce({ guestId: first }).mockResolvedValueOnce({ guestId: second })
    const redeemAccess = vi.fn(async () => ({ guestId: second, purpose: 'transfer' as const }))
    const createSession = vi.fn()
    const session = makeGuestSession(cache, { ...api, session: read, redeemAccess, createSession })
    await session.ensure()
    cache.setQueryData(roomsKey(first), { rooms: ['old room'] })
    await expect(session.recover('example', { purpose: 'transfer', receiver: { kind: 'anonymous' } })).resolves.toEqual({ kind: 'recovered', purpose: 'transfer', guest: second })
    expect(cache.getQueryData(roomsKey(first))).toBeUndefined()
    await expect(session.scoped(second, async (guest) => guest)).resolves.toBe(second)
    expect(createSession).not.toHaveBeenCalled()
    expect(redeemAccess).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('treats lost or mismatched recovery responses as uncertain (response=%s)', async (received) => {
    const cache = new QueryClient()
    const redeemAccess = vi.fn(async () => {
      if (!received) throw new ApiError(0, 'network_failure')
      return { guestId: second, purpose: 'transfer' as const }
    })
    const createSession = vi.fn()
    const read = vi.fn(async () => ({ guestId: first }))
    const session = makeGuestSession(cache, { ...api, session: read, redeemAccess, createSession })
    await expect(session.recover('example', { purpose: 'transfer', receiver: { kind: 'anonymous' } })).resolves.toEqual({ kind: 'uncertain', hasSession: true })
    expect(read).toHaveBeenCalledTimes(1)
    expect(redeemAccess).toHaveBeenCalledTimes(1)
    expect(createSession).not.toHaveBeenCalled()
    await expect(session.scoped(first, async (guest) => guest)).rejects.toMatchObject({ code: 'identity_changed' })
  })

  it.each(['connect', 'transfer'] as const)('restores only the verified receiver after a refused %s', async (purpose) => {
    const cache = new QueryClient()
    const receiver = { kind: 'other-profile', proof: 'original' } as const
    const refusal = new ApiError(429, 'http_error', 12345)
    const redeemAccess = vi.fn().mockRejectedValue(refusal)
    const accessPreview = vi.fn().mockResolvedValue({ purpose, receiver })
    const session = makeGuestSession(cache, { ...api, session: async () => ({ guestId: first }), redeemAccess, accessPreview })
    await expect(session.recover('example', { purpose, receiver })).resolves.toEqual({
      kind: 'rate-limited', error: refusal, retryAt: 12345, canRetry: true,
    })
    const sameReceiver = session.feedbackScope(first)
    await cache.fetchQuery(session.options)
    expect(sameReceiver()).toBe(true)
    expect(redeemAccess).toHaveBeenCalledTimes(1)
    expect(accessPreview).toHaveBeenCalledTimes(1)
  })

  it.each(['changed-cookie', 'session-read-failed', 'preview-failed'] as const)(
    'does not retain a refused redemption when receiver verification is %s', async (failure) => {
      const cache = new QueryClient()
      const receiver = { kind: 'other-profile', proof: 'original' } as const
      const refusal = new ApiError(429, 'http_error')
      const redeemAccess = vi.fn().mockRejectedValue(refusal)
      const accessPreview = vi.fn(async () => {
        if (failure === 'preview-failed') throw refusal
        return { purpose: 'transfer' as const, receiver: { ...receiver, proof: 'different-cookie' } }
      })
      const session = makeGuestSession(cache, { ...api, redeemAccess, accessPreview, session: async () => {
        if (failure === 'session-read-failed') throw refusal
        return { guestId: first }
      } })
      await expect(session.recover('example', { purpose: 'transfer', receiver })).resolves.toMatchObject({
        kind: 'rate-limited', error: refusal, canRetry: false,
      })
      expect(session.feedbackScope(first)()).toBe(false)
      expect(redeemAccess).toHaveBeenCalledTimes(1)
    },
  )

  it('discards an in-flight session read across redemption', async () => {
    const cache = new QueryClient()
    let completeOldRead: (value: { guestId: string }) => void = () => {}
    const oldRead = new Promise<{ guestId: string }>((resolve) => { completeOldRead = resolve })
    const read = vi.fn().mockImplementationOnce(() => oldRead).mockResolvedValueOnce({ guestId: second })
    const session = makeGuestSession(cache, { ...api, session: read, redeemAccess: async () => ({ guestId: second, purpose: 'transfer' }) })
    const pending = cache.fetchQuery(session.options).catch(() => undefined)
    await expect(session.recover('example', { purpose: 'transfer', receiver: { kind: 'anonymous' } })).resolves.toEqual({ kind: 'recovered', purpose: 'transfer', guest: second })
    completeOldRead({ guestId: first })
    await pending
    await expect(session.scoped(second, async (guest) => guest)).resolves.toBe(second)
  })
})

it('keeps scoped free-profile hints for successful and ambiguous overlapping mutations only', async () => {
  const body = { participantId: first, displayName: 'Олена' }
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(body))
    .mockResolvedValueOnce(Response.json({ error: { code: 'no_access' } }, { status: 403 }))
    .mockRejectedValueOnce(new TypeError('connection lost'))
    .mockResolvedValueOnce(Response.json({ error: { code: 'no_access' } }, { status: 403 }))
  vi.stubGlobal('fetch', fetch)
  const accepted = api.renameProfile(first, second, first, 1, 1, body.displayName)
  const denied = api.renameProfile(first, second, first, 1, 1, body.displayName)
  await expect(accepted).resolves.toEqual(body)
  await expect(denied).rejects.toMatchObject({ status: 403 })
  expect(recentlyChangedFreeProfile(first, second, ['rename', first, body.displayName])).toBe(true)
  expect(recentlyChangedFreeProfile(second, second, ['rename', first, body.displayName])).toBe(false)
  expect(recentlyChangedFreeProfile(first, second, ['rename', first, 'Інше ім’я'])).toBe(false)
  await expect(api.removeProfile(first, second, first, 1, 1)).rejects.toMatchObject({ status: 0 })
  await expect(api.removeProfile(first, second, second, 1, 1)).rejects.toMatchObject({ status: 403 })
  expect(recentlyChangedFreeProfile(first, second, ['remove', first])).toBe(true)
  expect(recentlyChangedFreeProfile(first, second, ['remove', second])).toBe(false)
})
