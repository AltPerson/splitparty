import { accessOptions, accessStatus, createGuest, identifyGuest, issueAccess, maxActiveSessions,
  previewAccess, redeemRecovery, resolveGuest, revokeAccess, revokeSession, updateLegacyRecovery } from './guest-store'
import type { RecoveryClaim, SessionPolicy } from './guest-store'
import type { WorkerEnv } from './environment'
import { explicitReadActivity, readSessionSecret, sessionCookie, sessionHash, sessionPolicy } from './session-auth'
import { rotateGuestSession } from './session-rotation'
import { accessPath, isAccessPurpose, isAccessReceiver } from '../domain/profile-access'
import { apiError as error, exactKeys, expectedGuestError, hashSecret, isRecord, newSecret, privateHeaders, readBody, readJson, reply,
  requestGuard, secretPattern, validId } from './http-security'

const routes = {
  '/api/session': 'GET, POST, DELETE',
  '/api/session/status': 'GET',
  '/api/recovery': 'POST, DELETE',
  '/api/recovery/redeem': 'POST',
  '/api/profile-access': 'GET, POST, DELETE',
  '/api/profile-access/preview': 'POST',
  '/api/profile-access/redeem': 'POST',
  '/api/profile-access/status': 'GET',
} as const
type GuestRoute = keyof typeof routes

export function isGuestRoute(path: string): path is GuestRoute {
  return Object.hasOwn(routes, path)
}

const connectHash = (token: string) => hashSecret(`splitparty:profile-connect:v1:${token}`)
const receiverProof = (token: string, hash: string) => hashSecret(`splitparty:access-receiver:v1:${token}:${hash}`)

async function profileAccess(request: Request, url: URL, path: GuestRoute, env: WorkerEnv,
  hash: string | undefined, policy: SessionPolicy) {
  const db = env.DB
  const { method } = request
  const body = method === 'GET' ? null : await readJson(request, 512)
  if (body instanceof Response) return body
  if (method === 'GET' && !(await readBody(request, 0))) return error(400, 'unexpected_body')
  if (url.search) return error(400, 'unexpected_query')
  const data = body?.value
  const preview = path === '/api/profile-access/preview'
  if (!preview && path !== '/api/profile-access/redeem') {
    return handleAccessIssuer(db, { request, url, path, hash, data })
  }

  const keys = preview ? ['token'] : ['token', 'receiver']
  if (!isRecord(data) || !exactKeys(data, ...keys) || typeof data.token !== 'string' || !secretPattern.test(data.token)) {
    return error(400, 'invalid_body')
  }
  const token = data.token
  const hashes = { transfer: await hashSecret(token), connect: await connectHash(token) }
  if (preview) {
    const plan = await previewAccess(db, hashes, hash ?? null)
    if (!plan) return error(400, 'invalid_recovery')
    const { purpose, receiver: kind } = plan
    if (kind === 'anonymous') return reply({ purpose, receiver: { kind } })
    if (!hash) throw new Error('Missing receiver session for profile preview')
    return reply({ purpose, receiver: { kind, proof: await receiverProof(token, hash) } })
  }

  if (!isAccessReceiver(data.receiver)) return error(400, 'invalid_body')
  const { kind } = data.receiver
  if (kind !== 'anonymous' && (!hash || data.receiver.proof !== await receiverProof(token, hash))) {
    return error(409, 'receiver_changed')
  }
  return completeRecovery(db, {
    hashes, receiver: { hash: hash ?? null, kind }, policy, secure: url.protocol === 'https:',
  })
}

async function completeRecovery(db: D1Database, { policy, secure, ...claim }:
  RecoveryClaim & { policy: SessionPolicy; secure: boolean }) {
  const secret = newSecret()
  const issued = await redeemRecovery(db, { ...claim, sessionHash: await hashSecret(secret), policy })
  // Legacy clients send no receiver and expect only a guest ID or a generic refusal.
  if ('code' in issued) {
    if (!claim.receiver || issued.code === 'invalid_recovery') return error(400, 'invalid_recovery')
    return error(409, issued.code)
  }
  const guestId = issued.guest_id
  const receipt = claim.receiver ? { guestId, purpose: issued.purpose } : { guestId }
  const cookie = sessionCookie(secure, { secret, maxAge: policy.absolute })
  return Response.json(receipt, { headers: { ...privateHeaders, 'Set-Cookie': cookie } })
}

type IssuerRequest = {
  request: Request
  url: URL
  path: GuestRoute
  hash: string | undefined
  data: unknown
}

async function handleAccessIssuer(db: D1Database, { request, url, path, hash, data }: IssuerRequest) {
  if (!hash) return error(401, 'session_required')
  const guestId = request.headers.get('X-Expected-Guest-Id')
  if (!validId(guestId)) return error(400, 'invalid_expected_guest')
  const actor = { hash, guestId }

  if (path === '/api/profile-access/status') {
    const id = request.headers.get('X-Profile-Access-Credential-Id')
    if (!validId(id)) return error(400, 'invalid_credential_id')
    const result = await accessStatus(db, actor, id)
    if (!result) return error(401, 'session_required')
    const mismatch = expectedGuestError(request, result.guest_id)
    if (mismatch) return mismatch
    return result.state ? reply({ state: result.state }) : error(404, 'credential_unavailable')
  }

  // The guarded write checks the actor atomically. Only a zero-row write needs a follow-up read.
  async function readOptions() {
    const current = await accessOptions(db, actor.hash)
    if (!current) return error(401, 'session_required')
    const mismatch = expectedGuestError(request, current.guest_id)
    if (mismatch) return mismatch
    return {
      activeSessions: current.active_sessions,
      maxActiveSessions,
      retryAfter: { connect: current.connect_retry_after, transfer: current.transfer_retry_after },
    }
  }

  if (request.method === 'DELETE') {
    if (!isRecord(data) || !exactKeys(data, 'credentialId')) return error(400, 'invalid_body')
    const { credentialId } = data
    if (credentialId !== null && !validId(credentialId)) return error(400, 'invalid_body')
    const result = await revokeAccess(db, actor, credentialId)
    if (!result.meta.changes) {
      const options = await readOptions()
      if (options instanceof Response) return options
    }
    return new Response(null, { status: 204, headers: privateHeaders })
  }

  if (request.method === 'POST') {
    if (!isRecord(data) || !exactKeys(data, 'purpose') || !isAccessPurpose(data.purpose)) return error(400, 'invalid_body')
    const { purpose } = data
    const secret = newSecret()
    const credentialId = crypto.randomUUID()
    const tokenHash = purpose === 'connect' ? await connectHash(secret) : await hashSecret(secret)
    const issued = await issueAccess(db, actor, { purpose, tokenHash, credentialId })
    if (issued) {
      const link = new URL(accessPath(purpose), url.origin)
      link.hash = secret
      return reply({ purpose, url: link.href, expiresAt: issued.expires_at, credentialId }, 201)
    }

    const options = await readOptions()
    if (options instanceof Response) return options
    if (purpose === 'connect' && options.activeSessions >= maxActiveSessions) return error(409, 'active_session_limit')
    return error(429, 'profile_access_cooldown', { 'Retry-After': String(Math.max(1, options.retryAfter[purpose])) })
  }

  const options = await readOptions()
  return options instanceof Response ? options : reply(options)
}

type GuestRequest = { request: Request; url: URL; now: number; policy: SessionPolicy }

async function handleSession(db: D1Database, { request, url, now, policy }: GuestRequest) {
  const secure = url.protocol === 'https:'
  const currentSecret = readSessionSecret(request, secure)
  if (request.method === 'DELETE') {
    if (currentSecret) await revokeSession(db, await hashSecret(currentSecret), now)
    const expired = sessionCookie(secure, { secret: '', maxAge: 0 })
    return new Response(null, { status: 204, headers: { ...privateHeaders, 'Set-Cookie': expired } })
  }

  if (currentSecret) {
    const hash = await hashSecret(currentSecret)
    const expected = request.headers.get('X-Expected-Guest-Id')
    // Session bootstrap permits explicit activity before the browser knows its guest ID.
    const active = request.method === 'POST' || explicitReadActivity(request, url)
    const mayRenew = active && (expected === null || validId(expected))
    if (mayRenew) {
      const rotated = await rotateGuestSession(db, { secret: currentSecret, hash, expected, policy, hashSecret })
      if (rotated) return Response.json({ guestId: rotated.guestId }, {
        headers: { ...privateHeaders, 'Set-Cookie': sessionCookie(secure, rotated) },
      })
    }
    const existing = mayRenew
      ? await resolveGuest(db, hash, now, policy.idle, expected ?? undefined)
      : await identifyGuest(db, hash, now)
    if (existing) return expectedGuestError(request, existing.guest_id) ?? reply({ guestId: existing.guest_id })
  }

  if (request.method !== 'POST') return error(401, 'session_required')
  const secret = newSecret()
  const guestId = await createGuest(db, await hashSecret(secret), now, policy)
  const cookie = sessionCookie(secure, { secret, maxAge: policy.absolute })
  return Response.json({ guestId }, { status: 201, headers: { ...privateHeaders, 'Set-Cookie': cookie } })
}

async function handleLegacyRecovery(db: D1Database, { request, url, now, policy }: GuestRequest) {
  const session = await sessionHash(request, url.protocol === 'https:')
  if (!session) return error(401, 'session_required')
  if (request.headers.has('X-Expected-Guest-Id')) {
    const actor = await identifyGuest(db, session, now)
    if (!actor) return error(401, 'session_required')
    const mismatch = expectedGuestError(request, actor.guest_id)
    if (mismatch) return mismatch
  }

  const credential = request.method === 'POST' ? newSecret() : undefined
  const expiresAt = now + policy.recovery
  const changed = await updateLegacyRecovery(db, {
    sessionHash: session, now, idle: policy.idle,
    replacement: credential ? { tokenHash: await hashSecret(credential), expiresAt } : null,
  })
  if (!changed) return error(401, 'session_required')
  if (!credential) return new Response(null, { status: 204, headers: privateHeaders })

  const link = new URL('/recover', url.origin)
  link.hash = credential
  return reply({ recoveryUrl: link.href, expiresAt }, 201)
}

async function recoveryInput(request: Request): Promise<string | Response> {
  const parsed = await readJson(request, 512)
  if (parsed instanceof Response) return parsed
  const data = parsed.value
  if (isRecord(data) && Object.keys(data).length === 1
    && typeof data.token === 'string' && secretPattern.test(data.token)) return data.token
  return error(400, 'invalid_body')
}

export async function handleGuest(request: Request, url: URL, path: GuestRoute, env?: WorkerEnv) {
  const rejected = requestGuard(request, url, routes[path], env?.ALLOW_LOCAL_HTTP)
  if (rejected) return rejected
  const secure = url.protocol === 'https:'
  if (!env?.DB) return error(503, 'identity_unavailable')

  try {
    const isProfileAccess = path.startsWith('/api/profile-access')
    if (!isProfileAccess && path !== '/api/recovery/redeem' && !(await readBody(request, 0))) return error(400, 'unexpected_body')
    const credentialInput = path === '/api/recovery/redeem' ? await recoveryInput(request) : undefined
    if (credentialInput instanceof Response) return credentialInput
    const now = Math.floor(Date.now() / 1000)
    const db = env.DB
    if (path === '/api/session/status') {
      const hash = await sessionHash(request, secure)
      const guest = hash && await identifyGuest(db, hash, now)
      if (!guest) return error(401, 'session_required')
      if (!request.headers.has('X-Expected-Guest-Id')) return error(400, 'invalid_expected_guest')
      const mismatch = expectedGuestError(request, guest.guest_id)
      return mismatch ?? Response.json({ guestId: guest.guest_id }, { headers: privateHeaders })
    }
    const policy = sessionPolicy(env, now)
    if (isProfileAccess) return await profileAccess(request, url, path, env, await sessionHash(request, secure), policy)
    if (credentialInput) {
      return await completeRecovery(db, {
        hashes: { transfer: await hashSecret(credentialInput), connect: null },
        receiver: null, policy, secure,
      })
    }

    const context = { request, url, now, policy }
    if (path === '/api/session') return await handleSession(db, context)
    if (path === '/api/recovery') return await handleLegacyRecovery(db, context)
    throw new Error('Unhandled guest route')
  } catch {
    // Do not expose D1 errors, request bodies, URL fragments, or credentials.
    return error(500, 'identity_operation_failed')
  }
}
