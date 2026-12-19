import { newSecret } from './http-security'
import { activeSession, oldSession, rotationWindowSeconds } from './retention-policy'
import type { SessionPolicy } from './guest-store'

type Rotation = { guest_id: string; successor_hash: string | null; salt: string | null }
type Successor = { guest_id: string; successor_hash: string; salt: string; max_age: number }
const encoder = new TextEncoder()

async function deriveSuccessor(secret: string, salt: string) {
  // The predecessor alone cannot predict a successor, and D1 stores no
  // bearer. A retry with the still-valid predecessor reproduces the cookie.
  const key = await crypto.subtle.importKey('raw', encoder.encode(salt), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode('splitparty:session-rotation:v1:' + secret))
  return btoa(String.fromCharCode(...new Uint8Array(signature))).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

type RotationInput = {
  secret: string
  hash: string
  expected: string | null
  policy: SessionPolicy
  hashSecret: (secret: string) => Promise<string>
}

export async function rotateGuestSession(db: D1Database, { secret, hash, expected, policy, hashSecret }: RotationInput) {
  // Short-lived local fixtures intentionally exercise exact expiry.
  if (policy.absolute <= rotationWindowSeconds || policy.idle <= rotationWindowSeconds) return null
  const eligible = `source.token_hash = ?1 AND (?2 IS NULL OR source.guest_id = ?2)
    AND ${activeSession('source')} AND (
      ${oldSession('source')} OR source.absolute_expires_at <= unixepoch() + ${rotationWindowSeconds}
    )`
  const source = await db.prepare(`SELECT source.guest_id, rotation.successor_hash, rotation.salt
    FROM guest_sessions AS source LEFT JOIN guest_session_rotations AS rotation ON rotation.source_hash = source.token_hash
    WHERE ${eligible}`).bind(hash, expected).first<Rotation>()
  if (!source) return null

  if (!source.successor_hash) {
    const salt = newSecret()
    const nextHash = await hashSecret(await deriveSuccessor(secret, salt))
    await db.batch([
      db.prepare(`INSERT INTO guest_session_rotations (source_hash, successor_hash, salt)
        SELECT source.token_hash, ?3, ?4 FROM guest_sessions AS source WHERE ${eligible}
        ON CONFLICT(source_hash) DO NOTHING`).bind(hash, expected, nextHash, salt),
      db.prepare(`INSERT INTO guest_sessions (token_hash, guest_id, created_at, idle_expires_at, absolute_expires_at)
        SELECT rotation.successor_hash, source.guest_id, unixepoch(), unixepoch() + ?4, unixepoch() + ?5
        FROM guest_session_rotations AS rotation JOIN guest_sessions AS source ON source.token_hash = rotation.source_hash
        WHERE rotation.source_hash = ?1 AND rotation.successor_hash = ?2 AND rotation.salt = ?3
          AND NOT EXISTS (SELECT 1 FROM guest_sessions WHERE token_hash = ?2 AND guest_id = source.guest_id)`)
        .bind(hash, nextHash, salt, Math.min(policy.idle, policy.absolute), policy.absolute),
    ])
  }

  const successor = await db.prepare(`SELECT next.guest_id, rotation.successor_hash, rotation.salt,
    next.absolute_expires_at - unixepoch() AS max_age
    FROM guest_sessions AS source JOIN guest_session_rotations AS rotation ON rotation.source_hash = source.token_hash
    JOIN guest_sessions AS next ON next.token_hash = rotation.successor_hash AND next.guest_id = source.guest_id
    WHERE ${eligible} AND ${activeSession('next')}`).bind(hash, expected).first<Successor>()
  if (!successor) return null
  return { guestId: successor.guest_id, hash: successor.successor_hash,
    secret: await deriveSuccessor(secret, successor.salt), maxAge: successor.max_age }
}
