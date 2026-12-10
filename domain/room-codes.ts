const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

export function generateRoomCode() {
  return Array.from(crypto.getRandomValues(new Uint8Array(8)), (byte) => alphabet[byte & 31]).join('')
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
