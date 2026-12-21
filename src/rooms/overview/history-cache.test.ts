import { readRoomHistory } from '../api/room-overview'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { asOverview } from '../../expenses/api/expenses'
import type { HistorySnapshot, OverviewReceipt } from '../../transport/api'
import { personalFinanceKey, queryClient, roomKey } from '../../identity/guest-session'
import { loadRoomOverview } from './load-room-overview'

const uid = (n: number) => '863249b3-180c-42b8-9fab-' + String(n).padStart(12, '0')
const guest = uid(1)
const viewer = uid(2)
const room = uid(3)
const reply = (body: unknown) => Response.json(body, { headers: { 'X-SplitParty-Finance': 'expense-allocation-v4' } })

function sample(sizes: number[]) {
  const rounds = sizes.map((expenseCount, index) => ({ id: uid(1000+index), roomId: room, sequence: index+1,
    finalizedAt: index+1, finalizedByParticipantId: viewer, expenseCount }))
  let n = 0
  const finalized = rounds.flatMap(round => Array.from({length:round.expenseCount}, () => ({
    id: uid(2000+n++), roomId: room, description: 'Dinner', amount: 2500, payerId: viewer, consumerIds: [viewer],
    createdByParticipantId: viewer, createdAt: 1, updatedAt: 1, revision: 1, deletedAt: null,
    allocationPolicy: 'payer_remainder_v1' as const, settlementRoundId: round.id,
  })))
  return { details: {room:{id:room, name:'Trip', createdAt:1, closedAt:null, participantId:viewer, isOrganizer:true, membershipVersion:0},
    participants:[{id:viewer,displayName:'Оля',claimed:true}]}, expenses: [], finalizedCount:finalized.length, finalized, rounds }
}
afterEach(() => vi.unstubAllGlobals())

describe('paired room history', () => {
  it.each([[], [2], [1,2,3,4,5,6,7,8,9,10], Array<number>(100).fill(1)].map(sizes => ({sizes})))(
    'reads complete immutable groups and reuses the validated pair', async ({sizes}) => {
      const full = sample(sizes)
      const fetch = vi.fn().mockResolvedValueOnce(reply(full)).mockResolvedValueOnce(reply({...full, rounds:null, finalized:null}))
      vi.stubGlobal('fetch',fetch)
      const first = await readRoomHistory({ guest, roomId: room })
      const warm = await readRoomHistory({ guest, roomId: room, previous: first })
      expect(fetch.mock.calls[0][0]).toBe('/api/rooms/'+room+'/expenses?include=active&pairedHistory=1')
      expect(fetch.mock.calls[1][0]).toContain('&knownFinalized='+full.finalizedCount+'&pairedHistory=1')
      expect(warm.rounds).toBe(first.rounds)
      expect(warm.finalized).toBe(first.finalized)
    })

  it('requests complete data for an evicted, partial, misgrouped or differently scoped pair', async () => {
    const full = sample([1,2])
    const good = {...full, guest}
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(reply(full)))
    vi.stubGlobal('fetch',fetch)
    for (const cached of [undefined, {...good, rounds:undefined}, {...good, finalized:undefined},
      {...good, rounds:good.rounds.slice(1)}, {...good, rounds:[good.rounds[1],good.rounds[0]]},
      {...good, finalized:good.finalized.slice(1)}, {...good, guest:uid(11)},
      {...good, details:{...good.details,room:{...good.details.room,id:uid(9)}}}]) {
      await readRoomHistory({ guest, roomId: room, previous: cached as HistorySnapshot | undefined })
    }
    expect(fetch.mock.calls.every(([url])=>!url.includes('knownFinalized'))).toBe(true)
  })

  it('refetches cold on a new viewer or membership generation, even with the same finalized count', async () => {
    const full = sample([2])
    const cached = {...full, guest}
    for (const [id, version, isOrganizer] of [[viewer,1,true],[uid(4),0,true],[viewer,0,false]] as const) {
      const changed = {...full, details:{room:{...full.details.room,participantId:id,membershipVersion:version,isOrganizer},
        participants:[{id,displayName:'Оля',claimed:true}]}}
      const fetch = vi.fn().mockResolvedValueOnce(reply({...changed, rounds:null, finalized:null})).mockResolvedValueOnce(reply(changed))
      vi.stubGlobal('fetch',fetch)
      const result = await readRoomHistory({ guest, roomId: room, previous: cached })
      expect(fetch.mock.calls).toHaveLength(2)
      expect(fetch.mock.calls[1][0]).not.toContain('knownFinalized')
      expect(result.rounds).not.toBe(cached.rounds)
      expect(result.details).toEqual(changed.details)
    }
  })

  it('adopts peer finalization and rejects incomplete, inconsistent and unbacked responses', async () => {
    const initial = sample([1])
    const changed = sample([1,2])
    const fetch = vi.fn().mockResolvedValueOnce(reply(changed))
    vi.stubGlobal('fetch',fetch)
    expect((await readRoomHistory({ guest, roomId: room, previous: {...initial,guest} })).finalizedCount).toBe(3)
    for (const body of [{...changed,rounds:null}, {...changed,finalized:null}, {...initial,rounds:null,finalized:null},
      {...changed,rounds:[changed.rounds[1],changed.rounds[1]]},
      {...changed,rounds:changed.rounds.map(round=>({...round,expenseCount:1}))}]) {
      fetch.mockResolvedValueOnce(reply(body))
      await expect(readRoomHistory({ guest, roomId: room })).rejects.toMatchObject({code:'invalid_response'})
    }
  })
})

describe('room overview reconciliation', () => {
  const key = roomKey(guest, room)
  const snapshot = sample([1])
  const previous = { ...asOverview(snapshot), history: { ...snapshot, guest } }
  const read = (receipt?: OverviewReceipt) => loadRoomOverview({
    guest, roomId: room, signal: new AbortController().signal, previous, receipt,
    view: 'active', activity: false, onHistoryFailure: vi.fn(),
  })

  afterEach(() => queryClient.clear())

  it('accepts an eligible receipt without a read when the cache stays current', async () => {
    queryClient.setQueryData(key, previous)
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    const receipt = { ...previous, syncRevision: 2 }

    expect(await read({ previous, snapshot: receipt, readCount: 1 })).toBe(receipt)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('rechecks the cache after a queued update races an eligible receipt', async () => {
    queryClient.setQueryData(key, previous)
    const fetch = vi.fn().mockResolvedValueOnce(reply(sample([1, 1])))
    vi.stubGlobal('fetch', fetch)

    const result = read({ previous, snapshot: previous, readCount: 1 })
    queueMicrotask(() => queryClient.setQueryData(key, { ...previous, finalizedCount: 2 }))

    expect((await result).finalizedCount).toBe(2)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it('reconciles an older count once and rejects a second rollback', async () => {
    queryClient.setQueryData(key, previous)
    const fetch = vi.fn().mockImplementation(() => Promise.resolve(reply(sample([]))))
    vi.stubGlobal('fetch', fetch)

    await expect(read()).rejects.toMatchObject({ status: 409, code: 'membership_changed' })
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(queryClient.getQueryData(key)).toBe(previous)
  })

  it('drops the previous generation’s history and child queries without touching another guest', async () => {
    queryClient.setQueryData(key, previous)
    const personal = personalFinanceKey(guest, room)
    const other = personalFinanceKey(uid(4), room)
    queryClient.setQueryData(personal, 'old')
    queryClient.setQueryData(other, 'other')
    const details = { ...snapshot.details, room: { ...snapshot.details.room, membershipVersion: 1 } }
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply({ ...snapshot, details })))

    const result = await read()
    expect(result.room.membershipVersion).toBe(1)
    expect(result.history).toBeUndefined()
    expect(queryClient.getQueryData(personal)).toBeUndefined()
    expect(queryClient.getQueryData(other)).toBe('other')
    expect(queryClient.getQueryData(key)).toBe(previous)
  })
})
