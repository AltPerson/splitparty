import { afterEach, describe, expect, it, vi } from 'vitest'
import { isAmbiguousWrite } from '../../transport/api'
import { createRoom } from './create-room'

const origin = 'https://splitparty.test'
const guest = '56c780fb-7d23-4b7f-8983-cd4f011da698'
const room = {
  id: 'c3bb0848-fa31-4f67-abc4-40aac333c3f7',
  name: 'Trip',
  createdAt: 1,
  closedAt: null,
  participantId: 'e3d96a76-c9da-40b0-bf42-b8a832111f02',
  isOrganizer: true,
}
const receipt = {
  room: { ...room, currency: 'EUR' },
  joinCode: '0123-4567',
  invitationUrl: origin + '/join#' + 'a'.repeat(43),
}

function respondWith(body: unknown) {
  const fetch = vi.fn(async () => Response.json(body, { status: 201 }))
  vi.stubGlobal('location', { origin })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

afterEach(() => vi.unstubAllGlobals())

describe('create room', () => {
  it('posts only the two names and selected currency and returns the full receipt', async () => {
    const fetch = respondWith(receipt)
    const input = { name: 'Trip', displayName: 'Organizer', currency: 'EUR', guest } as const

    await expect(createRoom(guest, input)).resolves.toEqual(receipt)

    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch).toHaveBeenCalledWith('/api/rooms', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ name: 'Trip', displayName: 'Organizer', currency: 'EUR' }),
    }))
  })

  it('defaults to UAH and accepts a legacy receipt without currency', async () => {
    const legacy = { ...receipt, room }
    const fetch = respondWith(legacy)

    await expect(createRoom(guest, { name: 'Trip', displayName: 'Organizer' })).resolves.toEqual(legacy)

    expect(fetch).toHaveBeenCalledWith('/api/rooms', expect.objectContaining({
      body: JSON.stringify({ name: 'Trip', displayName: 'Organizer', currency: 'UAH' }),
    }))
  })

  it('rejects an explicit null currency even when the request defaults to UAH', async () => {
    respondWith({ ...receipt, room: { ...room, currency: null } })

    await expect(createRoom(guest, { name: 'Trip', displayName: 'Organizer' }))
      .rejects.toMatchObject({ status: 201, code: 'invalid_response' })
  })

  it.each([
    ['missing membership', { room: undefined }],
    ['invalid participant', { room: { ...receipt.room, participantId: 'invalid' } }],
    ['invalid join code', { joinCode: 'invalid' }],
    ['foreign invitation', { invitationUrl: receipt.invitationUrl.replace(origin, 'https://other.test') }],
    ['wrong currency', { room: { ...room, currency: 'USD' } }],
    ['missing currency for EUR', { room }],
  ])('treats a 201 with %s as an uncertain write without replay', async (_, invalid) => {
    const fetch = respondWith({ ...receipt, ...invalid })

    const error = await createRoom(guest, { name: 'Trip', displayName: 'Organizer', currency: 'EUR' })
      .catch((failure: unknown) => failure)

    expect(error).toMatchObject({ status: 201, code: 'invalid_response' })
    expect(isAmbiguousWrite(error)).toBe(true)
    expect(fetch).toHaveBeenCalledTimes(1)
  })
})
