import { readCalculation } from './calculations'
import { afterEach, expect, it, vi } from 'vitest'
import { type Calculation } from '../../transport/api'

const roomId = '56c780fb-7d23-4b7f-8983-cd4f011da698'
const participantId = 'c3bb0848-fa31-4f67-abc4-40aac333c3f7'
const saved = {room:{id:roomId,name:'Кімната',closedAt:null},participantId,revision:1,rosterVersion:4,
  pendingInvolvement:false,hasFinalized:true,pairs:[]}
const warm = {...saved,room:{...saved.room,name:'Нова назва',closedAt:2},pendingInvolvement:true,hasFinalized:null,pairs:null}
const reply = (data: unknown) => Response.json(data,{headers:{'X-SplitParty-Finance':'expense-allocation-v4'}})
const read = (cached?: Calculation) => readCalculation({ guest: roomId, room: roomId, viewer: participantId, cached })
afterEach(()=>vi.unstubAllGlobals())

it('reuses both validated financial fields while accepting fresh room and pending metadata',async()=>{
  const fetch = vi.fn().mockResolvedValueOnce(reply(saved)).mockResolvedValueOnce(reply(warm))
  vi.stubGlobal('fetch',fetch)
  const initial=await read()
  const again=await read(initial)
  expect(again).toEqual({...warm,pairs:[],hasFinalized:true})
  expect(again.pairs).toBe(initial.pairs)
  expect(fetch.mock.calls.map(([path])=>path)).toEqual([
    '/api/rooms/'+roomId+'/calculations','/api/rooms/'+roomId+'/calculations?knownCalculation='+participantId+'.1.4',
  ])
})

it('loads the full response after eviction, partial cache, viewer/room mismatch or previous Worker schema',async()=>{
  const fetch=vi.fn()
  vi.stubGlobal('fetch',fetch)
  for (const cached of [undefined,{...saved,hasFinalized:undefined},{...saved,pairs:undefined},{...saved,participantId:roomId},
    {...saved,room:{...saved.room,id:participantId}},{...saved,rosterVersion:undefined}]) {
    fetch.mockResolvedValueOnce(reply(saved))
    await expect(read(cached as Calculation|undefined)).resolves.toEqual(saved)
    expect(fetch.mock.lastCall?.[0]).toBe('/api/rooms/'+roomId+'/calculations')
  }
})

it('rejects a reused payload without a matching complete cache, for either stale version or either missing field',async()=>{
  const fetch=vi.fn()
  vi.stubGlobal('fetch',fetch)
  fetch.mockResolvedValueOnce(reply(warm))
  await expect(read()).rejects.toMatchObject({code:'invalid_response'})
  for (const invalid of [{...warm,participantId:roomId},{...warm,revision:2},{...warm,rosterVersion:3},
    {...warm,pairs:undefined},{...warm,hasFinalized:undefined}]) {
    fetch.mockResolvedValueOnce(reply(invalid))
    await expect(read(saved)).rejects.toMatchObject({code:'invalid_response'})
  }
})
