const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

export function encodeRoomCode(bytes: Uint8Array) {
  if (bytes.length !== 8) throw new RangeError('Room codes require eight bytes')
  return Array.from(bytes, (byte) => alphabet[byte & 31]).join('')
}

export function normalizeRoomCode(value: unknown) {
  if (typeof value !== 'string') return null
  const compact = value.replace(/[\t\n\r -]/g, '')
  if (!/^[A-Za-z0-9]{8}$/.test(compact)) return null
  const canonical = compact.toUpperCase()
  return [...canonical].every((character) => alphabet.includes(character)) ? canonical : null
}

export function formatRoomCode(code: string) {
  return `${code.slice(0, 4)}-${code.slice(4)}`
}
