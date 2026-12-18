import { afterEach, expect, it, vi } from 'vitest'
import { deleteRoom, readDeletionState } from './delete-room'

const guest = '56c780fb-7d23-4b7f-8983-cd4f011da698'
const roomId = 'c3bb0848-fa31-4f67-abc4-40aac333c3f7'
const path = '/api/rooms/' + roomId + '/delete'

afterEach(() => vi.unstubAllGlobals())

it('posts an empty body and distinguishes a pending purge from a completed deletion', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ purgePending: true }, { status: 202 }))
    .mockResolvedValueOnce(Response.json({ purgePending: false }))
  vi.stubGlobal('fetch', fetch)

  await expect(deleteRoom(guest, roomId)).resolves.toEqual({ purgePending: true })
  await expect(deleteRoom(guest, roomId)).resolves.toEqual({ purgePending: false })
  expect(fetch).toHaveBeenCalledWith(path, expect.objectContaining({ method: 'POST', body: undefined }))
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('rejects malformed receipts and unknown status values without replaying deletion', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ purgePending: 'false' }))
    .mockResolvedValueOnce(Response.json({ state: 'deleted' }))
  vi.stubGlobal('fetch', fetch)

  await expect(deleteRoom(guest, roomId)).rejects.toMatchObject({ code: 'invalid_response' })
  await expect(readDeletionState(guest, roomId)).rejects.toMatchObject({ code: 'invalid_response' })
  expect(fetch).toHaveBeenLastCalledWith(path, expect.objectContaining({ method: 'GET' }))
  expect(fetch).toHaveBeenCalledTimes(2)
})
