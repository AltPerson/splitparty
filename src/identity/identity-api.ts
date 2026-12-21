import { accessPath, accessStates, isAccessPurpose, isAccessReceiver } from '../../domain/profile-access'
import type { AccessPurpose, AccessReceiver, AccessState } from '../../domain/profile-access'
import { credentialUrl, exactKeys, isId, record, request, timestamp } from '../transport/api'

export type AccessCredential = { purpose: AccessPurpose; url: string; expiresAt: number; credentialId: string }
export type AccessOptions = { activeSessions: number; maxActiveSessions: number; retryAfter: Record<AccessPurpose, number> }
export type AccessPreview = { purpose: AccessPurpose; receiver: AccessReceiver }

const statusTimeoutMs = 5_000

function session(value: unknown): value is { guestId: string } {
  return record(value) && isId(value.guestId)
}

function accessOptions(value: unknown): value is AccessOptions {
  if (!record(value) || !exactKeys(value, 'activeSessions', 'maxActiveSessions', 'retryAfter')) return false
  const { activeSessions, maxActiveSessions, retryAfter } = value
  return timestamp(activeSessions) && activeSessions > 0 && timestamp(maxActiveSessions) && maxActiveSessions > 0 &&
    record(retryAfter) && exactKeys(retryAfter, 'connect', 'transfer') &&
    timestamp(retryAfter.connect) && timestamp(retryAfter.transfer)
}

function accessCredential(value: unknown, purpose: AccessPurpose): value is AccessCredential {
  return record(value) && exactKeys(value, 'purpose', 'url', 'expiresAt', 'credentialId') &&
    value.purpose === purpose && credentialUrl(value.url, accessPath(purpose)) && isId(value.credentialId) &&
    timestamp(value.expiresAt) && value.expiresAt <= 8_640_000_000_000
}

function accessPreview(value: unknown): value is AccessPreview {
  return record(value) && exactKeys(value, 'purpose', 'receiver') &&
    isAccessPurpose(value.purpose) && isAccessReceiver(value.receiver)
}

function accessReceipt(value: unknown): value is { guestId: string; purpose: AccessPurpose } {
  return record(value) && exactKeys(value, 'guestId', 'purpose') && isId(value.guestId) && isAccessPurpose(value.purpose)
}

function accessStatus(value: unknown): value is { state: AccessState } {
  return record(value) && exactKeys(value, 'state') && accessStates.some(state => state === value.state)
}

export const identityApi = {
  session: (signal?: AbortSignal, activity = false, guest?: string) =>
    request('/api/session', session, { signal, activity, guest }),
  sessionStatus: (guest: string, signal: AbortSignal) => request('/api/session/status',
    (value): value is { guestId: string } => session(value) && exactKeys(value, 'guestId') && value.guestId === guest,
    { guest, signal, timeoutMs: statusTimeoutMs }),
  createSession: () => request('/api/session', session, { method: 'POST' }),

  accessOptions: (guest: string, signal?: AbortSignal) =>
    request('/api/profile-access', accessOptions, { guest, signal }),
  issueAccess: (guest: string, purpose: AccessPurpose) => request('/api/profile-access',
    (value): value is AccessCredential => accessCredential(value, purpose), { guest, method: 'POST', body: { purpose } }),
  accessPreview: (token: string, signal: AbortSignal) =>
    request('/api/profile-access/preview', accessPreview, { signal, method: 'POST', body: { token } }),
  redeemAccess: (token: string, receiver: AccessReceiver) =>
    request('/api/profile-access/redeem', accessReceipt, { method: 'POST', body: { token, receiver } }),
  accessStatus: (guest: string, credentialId: string, signal: AbortSignal) =>
    request('/api/profile-access/status', accessStatus, { guest, credentialId, signal, timeoutMs: statusTimeoutMs }),
}
