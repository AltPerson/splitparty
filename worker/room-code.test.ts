import { afterEach, expect, it, vi } from 'vitest'
import { withRoomCode } from './room-store'

afterEach(() => { vi.restoreAllMocks() })

it('draws fresh entropy on a code collision and stops after four failed writes', async () => {
  const random = vi.spyOn(crypto, 'getRandomValues')
  const conflict = new Error('UNIQUE constraint failed: room_invitations.join_code')
  const write = vi.fn(async (code: string) => {
    expect(code).toMatch(/^[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{8}$/)
    throw conflict
  })
  await expect(withRoomCode(write)).rejects.toBe(conflict)
  expect(write).toHaveBeenCalledTimes(4)
  expect(random).toHaveBeenCalledTimes(4)
  for (const [bytes] of random.mock.calls) expect(bytes).toBeInstanceOf(Uint8Array)
  const other = vi.fn().mockRejectedValue(new Error('other constraint'))
  await expect(withRoomCode(other)).rejects.toThrow('other constraint')
  expect(other).toHaveBeenCalledOnce()
})
