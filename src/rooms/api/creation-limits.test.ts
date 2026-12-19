import { afterEach, expect, it, vi } from 'vitest'
import { readRoomAllowance, readRoomCreationAvailability } from './creation-limits'

const guest = '56c780fb-7d23-4b7f-8983-cd4f011da698'
const resetAt = 1_800_000_000

afterEach(() => vi.unstubAllGlobals())

it('binds only the personal allowance to the guest and accepts shared availability without counts', async () => {
  const shared = { available: false, resetAt }
  const personal = { limit: 1, remaining: 1, resetAt: null }
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(shared)).mockResolvedValueOnce(Response.json(personal))
  vi.stubGlobal('fetch', fetch)

  await expect(readRoomCreationAvailability()).resolves.toEqual(shared)
  await expect(readRoomAllowance(guest)).resolves.toEqual(personal)
  expect(fetch.mock.calls[0][0]).toBe('/api/rooms/availability')
  expect(fetch.mock.calls[0][1].headers).not.toHaveProperty('X-Expected-Guest-Id')
  expect(fetch.mock.calls[1][0]).toBe('/api/rooms/allowance')
  expect(fetch.mock.calls[1][1].headers['X-Expected-Guest-Id']).toBe(guest)
})

it('rejects partial or impossible counts and mismatched personal deadlines', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  for (const counts of [{ limit: 5 }, { remaining: 2 }, { limit: 5, remaining: 6 }]) {
    fetch.mockResolvedValueOnce(Response.json({ available: true, resetAt, ...counts }))
    await expect(readRoomCreationAvailability()).rejects.toMatchObject({ code: 'invalid_response' })
  }
  for (const value of [{ remaining: 0, resetAt: null }, { remaining: 1, resetAt }]) {
    fetch.mockResolvedValueOnce(Response.json({ limit: 1, ...value }))
    await expect(readRoomAllowance(guest)).rejects.toMatchObject({ code: 'invalid_response' })
  }
})
