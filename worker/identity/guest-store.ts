import type { AccessPurpose, AccessReceiver, AccessState } from '../../domain/profile-access'
import { accessExpiry, activeSession, oldSession, profileAccessSeconds } from '../cleanup/retention-policy'

export type SessionPolicy = { idle: number; absolute: number; recovery: number }
export const maxActiveSessions = 2

type Identity = { guest_id: string }
const liveSession = `token_hash = ? AND ${activeSession('guest_sessions', 'MAX(?, unixepoch())')}`
const liveGuest = `SELECT guest_id FROM guest_sessions WHERE ${liveSession}`
const unusedRecovery = 'revoked_at IS NULL AND consumed_at IS NULL'
const nextAccessIssue = (purpose: string) => `COALESCE((SELECT created_at + ${profileAccessSeconds} FROM recovery_tokens
  WHERE guest_id = actor.guest_id AND purpose = ${purpose} AND credential_id IS NOT NULL ORDER BY created_at DESC LIMIT 1), 0)`
const activeAtDatabaseTime = activeSession('guest_sessions')
const currentDevice = `NOT EXISTS (SELECT 1 FROM guest_session_rotations WHERE source_hash = guest_sessions.token_hash)`
const liveCount = (guest: string) => `(SELECT count(*) FROM guest_sessions WHERE guest_id = ${guest} AND ${activeAtDatabaseTime} AND ${currentDevice})`
const hasCapacity = (guest: string) => `(SELECT count(*) FROM (
  SELECT 1 FROM guest_sessions WHERE guest_id = ${guest} AND ${activeAtDatabaseTime} AND ${currentDevice} LIMIT ${maxActiveSessions}
)) < ${maxActiveSessions}`

function touchSession(db: D1Database, hash: string, now: number, idle: number, skipNoop = false, expected?: string) {
  return db.prepare(`UPDATE guest_sessions
    SET idle_expires_at = CASE WHEN NOT (${oldSession('guest_sessions')}) AND ${currentDevice}
      THEN MAX(idle_expires_at, MIN(absolute_expires_at, ?)) ELSE idle_expires_at END
    WHERE ${liveSession}
    ${expected === undefined ? '' : 'AND guest_id = ?'}
    ${skipNoop ? `AND NOT (${oldSession('guest_sessions')}) AND ${currentDevice} AND idle_expires_at < MIN(absolute_expires_at, ?)` : ''}
    RETURNING guest_id`).bind(now + idle, hash, now, ...(expected === undefined ? [] : [expected]), ...(skipNoop ? [now + idle] : []))
}

export async function resolveGuest(db: D1Database, hash: string, now: number, idle: number, expected?: string) {
  return await touchSession(db, hash, now, idle, true, expected).first<Identity>() ?? identifyGuest(db, hash, now)
}

export function identifyGuest(db: D1Database, hash: string, now: number) {
  return db.prepare(liveGuest).bind(hash, now).first<Identity>()
}

export async function createGuest(db: D1Database, hash: string, now: number, policy: SessionPolicy) {
  const guestId = crypto.randomUUID()
  await db.batch([
    db.prepare('INSERT INTO guests (id, created_at) VALUES (?, ?)').bind(guestId, now),
    db.prepare(`INSERT INTO guest_sessions (token_hash, guest_id, created_at, idle_expires_at, absolute_expires_at)
      VALUES (?, ?, ?, ?, ?)`).bind(hash, guestId, now, now + Math.min(policy.idle, policy.absolute), now + policy.absolute),
  ])
  return guestId
}

export function revokeSession(db: D1Database, hash: string, now: number) {
  return db.prepare(`UPDATE guest_sessions SET revoked_at = MAX(?1, created_at) WHERE revoked_at IS NULL AND token_hash IN (
    SELECT ?2 UNION SELECT successor_hash FROM guest_session_rotations WHERE source_hash = ?2
    UNION SELECT source_hash FROM guest_session_rotations WHERE successor_hash = ?2
  )`)
    .bind(now, hash).run()
}

type LegacyRecoveryUpdate = {
  sessionHash: string
  now: number
  idle: number
  replacement: { tokenHash: string; expiresAt: number } | null
}

export async function updateLegacyRecovery(db: D1Database, { sessionHash, now, idle, replacement }: LegacyRecoveryUpdate) {
  // Legacy issue and revoke invalidate every pending link, including newer profile access links.
  // Recheck the session inside the same write transaction as revocation and issuance.
  const writes = [
    touchSession(db, sessionHash, now, idle),
    db.prepare(`UPDATE recovery_tokens SET revoked_at = MAX(?, unixepoch()), revoked_reason = ?
      WHERE guest_id = (${liveGuest}) AND ${unusedRecovery}`).bind(now, replacement ? 'replaced' : 'revoked', sessionHash, now),
  ]
  if (replacement) {
    writes.push(db.prepare(`INSERT INTO recovery_tokens (token_hash, guest_id, created_at, expires_at)
      SELECT ?, guest_id, ?, ? FROM guest_sessions WHERE ${liveSession}`)
      .bind(replacement.tokenHash, now, replacement.expiresAt, sessionHash, now))
  }
  const [sessionResult] = await db.batch<Identity>(writes)
  return sessionResult.results.length === 1
}

export function accessOptions(db: D1Database, session: string) {
  return db.prepare(`SELECT actor.guest_id, ${liveCount('actor.guest_id')} AS active_sessions,
    MAX(0, ${nextAccessIssue("'connect'")} - unixepoch()) AS connect_retry_after,
    MAX(0, ${nextAccessIssue("'transfer'")} - unixepoch()) AS transfer_retry_after
    FROM guest_sessions actor WHERE actor.token_hash = ? AND ${activeSession('actor')}`)
    .bind(session).first<Identity & { active_sessions: number; connect_retry_after: number; transfer_retry_after: number }>()
}

type ActingSession = { hash: string; guestId: string }
type AccessLink = { purpose: AccessPurpose; tokenHash: string; credentialId: string }

export function issueAccess(db: D1Database, actor: ActingSession, link: AccessLink) {
  const { purpose, tokenHash, credentialId } = link
  return db.prepare(`INSERT INTO recovery_tokens
    (token_hash, guest_id, created_at, expires_at, purpose, credential_id, issuer_hash)
    SELECT ?, actor.guest_id, unixepoch(), unixepoch() + ${profileAccessSeconds}, ?, ?, actor.token_hash
    FROM guest_sessions actor WHERE actor.token_hash = ? AND actor.guest_id = ? AND ${activeSession('actor')}
      AND (?6 = 'transfer' OR ${hasCapacity('actor.guest_id')})
      AND ${nextAccessIssue('?6')} <= unixepoch()
    RETURNING expires_at`).bind(tokenHash, purpose, credentialId, actor.hash, actor.guestId, purpose)
    .first<{ expires_at: number }>()
}

export function revokeAccess(db: D1Database, actor: ActingSession, credentialId: string | null) {
  return db.prepare(`UPDATE recovery_tokens SET revoked_at = unixepoch(), revoked_reason = 'revoked'
    WHERE guest_id = (SELECT guest_id FROM guest_sessions WHERE token_hash = ? AND guest_id = ? AND ${activeAtDatabaseTime})
      AND (? IS NULL OR credential_id = ?) AND ${unusedRecovery}`)
    .bind(actor.hash, actor.guestId, credentialId, credentialId).run()
}

export function accessStatus(db: D1Database, actor: ActingSession, credentialId: string) {
  return db.prepare(`SELECT actor.guest_id, CASE
      WHEN token.token_hash IS NULL THEN NULL
      WHEN token.consumed_at IS NOT NULL THEN 'consumed'
      WHEN token.revoked_at IS NOT NULL THEN COALESCE(token.revoked_reason, 'revoked')
      WHEN (${accessExpiry('token')}) <= unixepoch() THEN 'expired'
      ELSE 'pending' END AS state
    FROM guest_sessions actor
    LEFT JOIN recovery_tokens token ON token.credential_id = ? AND token.purpose = 'connect'
      AND (token.issuer_hash = actor.token_hash OR token.issuer_hash = (
        SELECT source_hash FROM guest_session_rotations WHERE successor_hash = actor.token_hash
      )) AND token.guest_id = actor.guest_id AND actor.guest_id = ?
    WHERE actor.token_hash = ? AND ${activeSession('actor')}`)
    .bind(credentialId, actor.guestId, actor.hash).first<Identity & { state: AccessState | null }>()
}

type AccessHashes = { transfer: string; connect: string | null }
const matchingToken = "((recovery_tokens.token_hash = ?1 AND purpose = 'transfer') OR (recovery_tokens.token_hash = ?2 AND purpose = 'connect'))"

export function previewAccess(db: D1Database, hashes: AccessHashes, receiverHash: string | null) {
  return db.prepare(`SELECT purpose, CASE
      WHEN receiver.guest_id IS NULL THEN 'anonymous'
      WHEN receiver.guest_id = recovery_tokens.guest_id THEN 'same-profile'
      ELSE 'other-profile' END AS receiver
    FROM recovery_tokens LEFT JOIN guest_sessions receiver ON receiver.token_hash = ?3 AND ${activeSession('receiver')}
    WHERE ${matchingToken} AND recovery_tokens.revoked_at IS NULL AND consumed_at IS NULL
      AND (${accessExpiry('recovery_tokens')}) > unixepoch()`)
    .bind(hashes.transfer, hashes.connect, receiverHash)
    .first<{ purpose: AccessPurpose; receiver: AccessReceiver['kind'] }>()
}

type RedeemFailure = 'invalid_recovery' | 'receiver_changed' | 'already_connected' | 'active_session_limit'
type Redemption = { guest_id: string; purpose: AccessPurpose } | { code: RedeemFailure }
type ClaimStatus = { purpose: AccessPurpose; code: RedeemFailure }

// Only the legacy transfer route can omit the receiver check.
export type RecoveryClaim =
  | { hashes: AccessHashes; receiver: { hash: string | null; kind: AccessReceiver['kind'] } }
  | { hashes: { transfer: string; connect: null }; receiver: null }

export async function redeemRecovery(db: D1Database, { hashes, receiver, sessionHash, policy }:
  RecoveryClaim & { sessionHash: string; policy: SessionPolicy }): Promise<Redemption> {
  const currentReceiver = `(SELECT guest_id FROM guest_sessions WHERE token_hash = ?3 AND ${activeAtDatabaseTime})`
  const receiverMatches = `(?4 IS NULL OR CASE ?4
    WHEN 'anonymous' THEN ${currentReceiver} IS NULL
    WHEN 'same-profile' THEN ${currentReceiver} = recovery_tokens.guest_id
    WHEN 'other-profile' THEN ${currentReceiver} <> recovery_tokens.guest_id END)`
  const capacity = hasCapacity('recovery_tokens.guest_id')
  const guard = `${matchingToken} AND ${unusedRecovery} AND (${accessExpiry('recovery_tokens')}) > unixepoch()`
  const claimBindings = [hashes.transfer, hashes.connect, receiver?.hash ?? null, receiver?.kind ?? null] as const

  // The new session hash ties every write to the claim won by this batch.
  const claimToken = db.prepare(`UPDATE recovery_tokens SET consumed_at = unixepoch(), claim_hash = ?5
      WHERE ${guard} AND ${receiverMatches} AND
        (purpose = 'transfer' OR (?4 <> 'same-profile' AND ${capacity}))`).bind(...claimBindings, sessionHash)
  const createSession = db.prepare(`INSERT INTO guest_sessions (token_hash, guest_id, created_at, idle_expires_at, absolute_expires_at)
      SELECT claim_hash, guest_id, consumed_at, consumed_at + ?3, consumed_at + ?4
      FROM recovery_tokens WHERE ${matchingToken} AND claim_hash = ?5 RETURNING guest_id`)
    .bind(hashes.transfer, hashes.connect, Math.min(policy.idle, policy.absolute), policy.absolute, sessionHash)
  const revokeOthersOnTransfer = db.prepare(`UPDATE guest_sessions SET revoked_at = unixepoch()
      WHERE guest_id = (SELECT guest_id FROM recovery_tokens WHERE ${matchingToken} AND claim_hash = ?3 AND purpose = 'transfer')
        AND token_hash <> ?3 AND revoked_at IS NULL`).bind(hashes.transfer, hashes.connect, sessionHash)
  const readClaimStatus = db.prepare(`SELECT purpose, CASE
        WHEN NOT COALESCE(${receiverMatches}, 0) THEN 'receiver_changed'
        WHEN purpose = 'connect' AND ?4 = 'same-profile' THEN 'already_connected'
        WHEN purpose = 'connect' AND NOT (${capacity}) THEN 'active_session_limit'
        ELSE 'invalid_recovery' END AS code
      FROM recovery_tokens WHERE (${guard}) OR (${matchingToken} AND claim_hash = ?5)`).bind(...claimBindings, sessionHash)

  const [, issued, , status] = await db.batch<Identity | ClaimStatus>([
    claimToken, createSession, revokeOthersOnTransfer, readClaimStatus,
  ])
  const guest = issued.results[0]
  const outcome = status.results[0]
  // The final SELECT also returns a code for successful claims. Only the INSERT proves success.
  if (guest) {
    if (!('guest_id' in guest) || !outcome || !('purpose' in outcome)) throw new Error('Incomplete recovery receipt')
    return { guest_id: guest.guest_id, purpose: outcome.purpose }
  }
  return { code: outcome && 'code' in outcome ? outcome.code : 'invalid_recovery' }
}
