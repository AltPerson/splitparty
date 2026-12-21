import { readExpense } from './expenses'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isAmbiguousWrite } from '../../transport/api'
import { createExpense } from './create-expense'

const guest = '56c780fb-7d23-4b7f-8983-cd4f011da698'
const roomId = 'c3bb0848-fa31-4f67-abc4-40aac333c3f7'
const participantId = 'e3d96a76-c9da-40b0-bf42-b8a832111f02'
const payerId = 'd57aa936-249b-4708-9c28-ee351a1c2f6c'
const attempt = {
  operationId: crypto.randomUUID(),
  participantId,
  membershipVersion: 0,
  rosterVersion: 4,
  input: { description: 'Train', amount: 101, payerId, consumerIds: [participantId] },
}
const expense = {
  ...attempt.input,
  id: crypto.randomUUID(),
  roomId,
  createdByParticipantId: participantId,
  allocationPolicy: 'payer_remainder_v1',
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
  deletedAt: null,
  settlementRoundId: null,
}
const purchase = { guest, roomId, attempt }
const headers = { 'X-SplitParty-Finance': 'expense-create-v5' }
const readHeaders = { 'X-SplitParty-Finance': 'expense-allocation-v4' }

afterEach(() => vi.unstubAllGlobals())

describe('create expense', () => {
  it('reuses the saved purchase on explicit retry and accepts an edited, settled row', async () => {
    const settled = { ...expense, amount: 205, revision: 2, updatedAt: 2, settlementRoundId: crypto.randomUUID() }
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ expense }, { status: 201, headers }))
      .mockResolvedValueOnce(Response.json({ expense: settled }, { status: 200, headers }))
    vi.stubGlobal('fetch', fetch)

    await expect(createExpense(purchase)).resolves.toStrictEqual({ expense })
    expect(fetch).toHaveBeenCalledTimes(1)
    await expect(createExpense(purchase)).resolves.toStrictEqual({ expense: settled })

    expect(fetch).toHaveBeenCalledTimes(2)
    for (const [path, options] of fetch.mock.calls) {
      expect(path).toBe(`/api/rooms/${roomId}/expenses`)
      expect(options.method).toBe('POST')
      expect(options.headers).toMatchObject({
        ...headers,
        'Idempotency-Key': attempt.operationId,
        'X-Expected-Guest-Id': guest,
        'X-Membership-Version': '0',
        'X-Roster-Version': '4',
      })
      expect(options.headers).not.toHaveProperty('X-SplitParty-Overview')
      expect(JSON.parse(options.body)).toEqual(attempt.input)
    }
  })

  it('rejects missing and v4 response headers but preserves a Worker refusal without a protocol header', async () => {
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ expense }, { headers: readHeaders }))
      .mockResolvedValueOnce(Response.json({ expense }))
      .mockResolvedValueOnce(Response.json({ error: { code: 'financial_client_update_required' } }, { status: 409 }))
    vi.stubGlobal('fetch', fetch)

    await expect(createExpense(purchase)).rejects.toMatchObject({ code: 'invalid_financial_protocol' })
    await expect(createExpense(purchase)).rejects.toMatchObject({ code: 'invalid_financial_protocol' })
    await expect(createExpense(purchase)).rejects.toMatchObject({ status: 409, code: 'financial_client_update_required' })
    expect(fetch).toHaveBeenCalledTimes(3)
    for (const [, options] of fetch.mock.calls) {
      expect(options.headers).toMatchObject({ ...headers, 'Idempotency-Key': attempt.operationId })
    }
  })

  it.each([
    ['wrong room', { roomId: guest }],
    ['wrong creator', { createdByParticipantId: guest }],
    ['legacy allocation', { allocationPolicy: 'legacy_id_v1' }],
    ['deleted expense', { deletedAt: 2 }],
    ['fractional amount', { amount: 1.5 }],
    ['excessive amount', { amount: 100_000_001 }],
  ])('treats a 201 with %s as uncertain without resending', async (_, invalid) => {
    const receipt = { expense: { ...expense, id: crypto.randomUUID(), ...invalid } }
    const fetch = vi.fn(async () => Response.json(receipt, { status: 201, headers }))
    vi.stubGlobal('fetch', fetch)

    const error = await createExpense(purchase).catch((failure: unknown) => failure)

    expect(error).toMatchObject({ status: 201, code: 'invalid_response' })
    expect(isAmbiguousWrite(error)).toBe(true)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each([{ createdByParticipantId: guest }, { deletedAt: 2 }])(
    'does not remember the policy of a rejected receipt %o', async invalid => {
      const id = crypto.randomUUID()
      const legacy = { ...expense, id, allocationPolicy: 'legacy_id_v1' }
      const fetch = vi.fn()
        .mockResolvedValueOnce(Response.json({ expense: { ...expense, id, ...invalid } }, { status: 201, headers }))
        .mockResolvedValueOnce(Response.json({ expense: legacy }, { headers: readHeaders }))
      vi.stubGlobal('fetch', fetch)

      await expect(createExpense(purchase)).rejects.toMatchObject({ status: 201, code: 'invalid_response' })
      await expect(readExpense({ guest, roomId, expenseId: id })).resolves.toEqual({ expense: legacy })
    },
  )

  it('rejects an unexpected success status even with a valid v5 receipt', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ expense }, { status: 202, headers }))
    await expect(createExpense(purchase)).rejects.toMatchObject({ status: 202, code: 'invalid_response' })
  })

  it('rejects a legacy policy before caching it and shares the accepted replay policy with reads', async () => {
    const current = { ...expense, id: crypto.randomUUID() }
    const legacy = { ...current, allocationPolicy: 'legacy_id_v1' }
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ expense: legacy }, { status: 201, headers }))
      .mockResolvedValueOnce(Response.json({ expense: current }, { status: 200, headers }))
      .mockResolvedValueOnce(Response.json({ expense: legacy }, { headers: readHeaders }))
    vi.stubGlobal('fetch', fetch)

    await expect(createExpense(purchase)).rejects.toMatchObject({ status: 201, code: 'invalid_response' })
    await expect(createExpense(purchase)).resolves.toEqual({ expense: current })
    await expect(readExpense({ guest, roomId, expenseId: current.id })).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('requests and decodes the active overview alongside the receipt', async () => {
    const details = {
      room: { id: roomId, name: 'Trip', participantId, isOrganizer: true, createdAt: 1, closedAt: null },
      participants: [
        { id: participantId, displayName: 'Alex', claimed: true },
        { id: payerId, displayName: 'Sam', claimed: false },
      ],
    }
    const overview = { details, expenses: [expense], finalizedCount: 0, syncRevision: 3 }
    const fetch = vi.fn(async () => Response.json({ expense, overview }, { status: 201, headers }))
    vi.stubGlobal('fetch', fetch)

    await expect(createExpense({ ...purchase, includeOverview: true })).resolves.toEqual({
      expense,
      overview: { ...details, pending: [expense], finalizedCount: 0, syncRevision: 3 },
    })
    expect(fetch).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      headers: expect.objectContaining({ 'X-SplitParty-Overview': '1' }),
    }))
  })

  it.each([
    ['absent', { expense }, { expense }],
    ['null', { expense, overview: null }, { expense, overview: null }],
    ['malformed', { expense, overview: {} }, { expense, overview: null }],
  ])('preserves a confirmed write when the overview is %s', async (_, receipt, expected) => {
    vi.stubGlobal('fetch', async () => Response.json(receipt, { status: 201, headers }))
    await expect(createExpense({ ...purchase, includeOverview: true })).resolves.toStrictEqual(expected)
  })
})
