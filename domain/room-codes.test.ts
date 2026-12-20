import { describe, expect, it } from 'vitest'
import { formatRoomCode, encodeRoomCode, normalizeRoomCode } from './room-codes'

describe('room invitation codes', () => {
  it('encodes eight characters from the allowed alphabet and formats them for sharing', () => {
    for (let sample = 0; sample < 64; sample++) {
      const code = encodeRoomCode(Uint8Array.from({ length: 8 }, (_, i) => sample * 8 + i))
      expect(code).toMatch(/^[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{8}$/)
      expect(formatRoomCode(code)).toBe(`${code.slice(0, 4)}-${code.slice(4)}`)
      expect(normalizeRoomCode(formatRoomCode(code).toLowerCase())).toBe(code)
    }
  })

  it('uses the low five bits of exactly eight bytes', () => {
    expect(encodeRoomCode(Uint8Array.of(0, 1, 9, 10, 30, 31, 32, 255))).toBe('019AYZ0Z')
    for (const size of [0, 7, 9]) expect(() => encodeRoomCode(new Uint8Array(size))).toThrow(RangeError)
  })

  it('normalizes pasted ASCII codes and rejects ambiguous letters, Unicode and wrong lengths', () => {
    expect(normalizeRoomCode(' k7m4 --\n p9tx ')).toBe('K7M4P9TX')
    for (const value of [null, 12345678, 'K7M4P9T', 'K7M4P9TXX', '0000OILO', '12U45678', '123456ß', '１2345678', 'K7M4/P9TX']) {
      expect(normalizeRoomCode(value)).toBeNull()
    }
  })
})
