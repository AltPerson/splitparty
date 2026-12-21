import type { WorkerEnv } from '../environment'
import { identifyGuest, resolveGuest } from './guest-store'
import type { SessionPolicy } from './guest-store'
import { apiError, expectedGuestError, hashSecret, secretPattern, validId } from '../http/http-security'
import { legacyRecoverySeconds, sessionAbsoluteSeconds, sessionIdleSeconds } from '../cleanup/retention-policy'
import { rotateGuestSession } from './session-rotation'

function duration(value: string | undefined, maximum: number, now: number) {
  if (value === undefined) return maximum
  const seconds = Number(value)
  if (!/^\d+$/.test(value) || seconds < 1 || seconds > maximum || !Number.isSafeInteger(now + seconds)) {
    throw new Error('Invalid credential lifetime')
  }
  return seconds
}

export function sessionPolicy(env: WorkerEnv, now: number): SessionPolicy {
  return {
    idle: duration(env.SESSION_IDLE_SECONDS, sessionIdleSeconds, now),
    absolute: duration(env.SESSION_ABSOLUTE_SECONDS, sessionAbsoluteSeconds, now),
    recovery: duration(env.RECOVERY_TTL_SECONDS, legacyRecoverySeconds, now),
  }
}

export function readSessionSecret(request: Request, secure: boolean) {
  const prefix = `${nameForTransport(secure)}=`
  const cookies = (request.headers.get('Cookie') ?? '').split(';')
    .map((part) => part.trim()).filter((part) => part.startsWith(prefix))
  if (cookies.length !== 1) return
  const secret = cookies[0].slice(prefix.length)
  if (secretPattern.test(secret)) return secret
}

export function sessionCookie(secure: boolean, { secret, maxAge }: { secret: string; maxAge: number }) {
  return `${nameForTransport(secure)}=${secret}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`
}

function nameForTransport(secure: boolean) {
  return secure ? '__Host-splitparty' : 'splitparty-dev'
}

export async function sessionHash(request: Request, secure: boolean) {
  const cookie = readSessionSecret(request, secure)
  return cookie ? hashSecret(cookie) : undefined
}

export function explicitReadActivity(request: Request, url: URL) {
  if (request.method !== 'GET' || request.headers.get('X-Session-Activity') !== 'explicit') return false
  const origin = request.headers.get('Origin')
  const site = request.headers.get('Sec-Fetch-Site')
  return origin === null ? site === 'same-origin' : origin === url.origin && (site === null || site === 'same-origin')
}

type SessionActivity = {
  renew: boolean
  rotatedCookie?: (cookie: string) => void
}

export async function authenticatedSession(request: Request, url: URL, env: WorkerEnv,
  { renew, rotatedCookie }: SessionActivity = { renew: false }) {
  const secure = url.protocol === 'https:'
  const secret = readSessionSecret(request, secure)
  if (!secret) return
  const hash = await hashSecret(secret)
  const now = Math.floor(Date.now() / 1000)
  const expected = request.headers.get('X-Expected-Guest-Id')
  // Unlike session bootstrap, a product GET can renew only for a known guest.
  const mayRenew = renew && (validId(expected) || expected === null && request.method !== 'GET')
  if (mayRenew && rotatedCookie) {
    const rotated = await rotateGuestSession(env.DB, { secret, hash, expected, policy: sessionPolicy(env, now) })
    if (rotated) {
      rotatedCookie(sessionCookie(secure, rotated))
      return { guestId: rotated.guestId, hash: rotated.hash }
    }
  }
  const guest = mayRenew
    ? await resolveGuest(env.DB, hash, now, duration(env.SESSION_IDLE_SECONDS, sessionIdleSeconds, now), expected ?? undefined)
    : await identifyGuest(env.DB, hash, now)
  if (guest) return { guestId: guest.guest_id, hash }
}

// Product endpoints choose their activity policy before enforcing the caller's
// expected identity. The socket handshake has its own subprotocol identity.
export async function requireGuestSession(request: Request, url: URL, env: WorkerEnv, activity: SessionActivity) {
  const session = await authenticatedSession(request, url, env, activity)
  if (!session) return apiError(401, 'session_required')
  return expectedGuestError(request, session.guestId) ?? session
}
