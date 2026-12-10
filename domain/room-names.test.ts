import { describe, expect, it } from 'vitest'
import { newParticipantName, newRoomLabel, participantName, roomLabel } from './room-names'

describe('room text and participant names', () => {
  it('keeps display casing and folds Unicode whitespace, compatibility forms and case in the comparison key', () => {
    expect(participantName('  ＭＡＸ\u00a0  Müller  ')).toEqual({
      display: 'ＭＡＸ Müller', normalized: 'max müller',
    })
    expect(participantName('max\u2009 MU\u0308LLER')?.normalized).toBe('max müller')
  })

  it('normalizes the displayed title to NFC', () => {
    expect(roomLabel('  Cafe\u0301   room ')).toBe('Café room')
  })

  it.each(['', '   ', 'a\nname', 'a\u0000b', '\ud800', 'a'.repeat(81), 3])('rejects invalid text %#', (value) => {
    expect(roomLabel(value)).toBeUndefined()
    expect(participantName(value)).toBeUndefined()
  })

  it('uses Unicode code points rather than UTF-16 units for the length boundary', () => {
    expect(roomLabel('🎉'.repeat(80))).toBe('🎉'.repeat(80))
    expect(roomLabel('🎉'.repeat(81))).toBeUndefined()
  })

  it.each([0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069])(
    'rejects directional control %# on writes while preserving legacy reads and comparison', (control) => {
      const legacy = `А${String.fromCodePoint(control)}да`
      expect(newRoomLabel(legacy)).toBeUndefined()
      expect(newParticipantName(legacy)).toBeUndefined()
      expect(roomLabel(legacy)).toBe(legacy)
      expect(participantName(legacy)?.normalized).toBe(legacy.toLowerCase())
    },
  )

  it.each(['Олена', 'Mu\u0308ller', 'مرحبا', 'שלום', '東京', 'می\u200cنا', 'Гість 🧑‍🍳'])('preserves valid new names %#', (name) => {
    expect(newRoomLabel(name)).toBe(name.normalize('NFC'))
    expect(newParticipantName(name)).toEqual(participantName(name))
  })
})
