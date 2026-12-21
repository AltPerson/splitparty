import { afterEach, expect, it, vi } from 'vitest'
import worker from '../index'
import { cleanupExpiredRooms } from './room-cleanup'
import { cleanupExpiredCredentials } from './credential-cleanup'
import { cleanupOrphanGuests } from './guest-cleanup'

vi.mock('./room-cleanup', () => ({ cleanupExpiredRooms: vi.fn() }))
vi.mock('./credential-cleanup', () => ({ cleanupExpiredCredentials: vi.fn() }))
vi.mock('./guest-cleanup', () => ({ cleanupOrphanGuests: vi.fn() }))

afterEach(() => {
  vi.clearAllMocks()
  vi.restoreAllMocks()
})

const scheduled = () => worker.scheduled({} as ScheduledController, { DB: {} as D1Database })

it('stops a failed room sweep before touching credentials or guests', async () => {
  vi.mocked(cleanupExpiredRooms).mockRejectedValueOnce(new Error('room interrupted'))
  await expect(scheduled()).rejects.toThrow('room interrupted')
  expect(cleanupExpiredCredentials).not.toHaveBeenCalled()
  expect(cleanupOrphanGuests).not.toHaveBeenCalled()
})

it('awaits the credential sweep and isolates failures in both retention jobs', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  const error = vi.spyOn(console, 'error').mockImplementation(() => {})
  let interrupt!: () => void
  const credentials = new Promise<never>((_, reject) => {
    interrupt = () => reject(new Error('credential interrupted'))
  })
  vi.mocked(cleanupExpiredCredentials).mockReturnValueOnce(credentials)
  vi.mocked(cleanupOrphanGuests).mockRejectedValueOnce(new Error('guest interrupted'))
  const run = scheduled()
  await Promise.resolve()
  expect(cleanupExpiredCredentials).toHaveBeenCalledOnce()
  expect(cleanupOrphanGuests).not.toHaveBeenCalled()
  interrupt()
  await run
  expect(cleanupExpiredRooms).toHaveBeenCalledBefore(vi.mocked(cleanupExpiredCredentials))
  expect(cleanupExpiredCredentials).toHaveBeenCalledBefore(vi.mocked(cleanupOrphanGuests))
  expect(error.mock.calls).toEqual([['Credential cleanup failed'], ['Orphan guest cleanup failed']])
})
