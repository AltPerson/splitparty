const invalidCharacters = /[\p{Cc}\p{Cs}]/u
const bidiControls = /\p{Bidi_Control}/u
const whitespace = /\p{White_Space}+/gu

export type ParticipantName = { display: string; normalized: string }

export function roomLabel(value: unknown) {
  if (typeof value !== 'string' || invalidCharacters.test(value)) return
  const display = value.normalize('NFC').replace(whitespace, ' ').trim()
  if (!display || [...display].length > 80) return
  return display
}

export function participantName(value: unknown): ParticipantName | undefined {
  const display = roomLabel(value)
  if (!display) return
  const normalized = display.normalize('NFKC').replace(whitespace, ' ').trim().toLowerCase()
  if (normalized) return { display, normalized }
}

// Stored names retain their original canonical form and comparison key.
export function newRoomLabel(value: unknown) {
  return typeof value === 'string' && !bidiControls.test(value) ? roomLabel(value) : undefined
}

export function newParticipantName(value: unknown) {
  return typeof value === 'string' && !bidiControls.test(value) ? participantName(value) : undefined
}
