import { afterEach, expect, it, vi } from 'vitest'
import { renameRoom } from './rename-room'

const guest = '56c780fb-7d23-4b7f-8983-cd4f011da698'
const roomId = 'c3bb0848-fa31-4f67-abc4-40aac333c3f7'

afterEach(() => vi.unstubAllGlobals())

it('sends the original membership and name revisions and accepts only the submitted name', async () => {
  const change = { roomId, name: 'Trip', actorVersion: 3, nameRevision: 7 }
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ name: 'Trip' }))
    .mockResolvedValueOnce(Response.json({ name: 'Another title' }))
  vi.stubGlobal('fetch', fetch)

  await expect(renameRoom(guest, change)).resolves.toEqual({ name: 'Trip' })
  expect(fetch).toHaveBeenCalledWith('/api/rooms/' + roomId + '/rename', expect.objectContaining({
    method: 'POST',
    headers: expect.objectContaining({ 'X-Expected-Guest-Id': guest }),
    body: JSON.stringify({ name: 'Trip', actorVersion: 3, nameRevision: 7 }),
  }))
  await expect(renameRoom(guest, change)).rejects.toMatchObject({ code: 'invalid_response' })
  expect(fetch).toHaveBeenCalledTimes(2)
})
