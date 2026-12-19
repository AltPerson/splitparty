import { accessPath, accessStates, isAccessPurpose, isAccessReceiver } from '../domain/profile-access'
import type { AccessPurpose, AccessReceiver, AccessState } from '../domain/profile-access'
import { credentialUrl, exactKeys, isId, record, request, timestamp } from './api'

const session = (value: unknown): value is { guestId: string } => record(value) && isId(value.guestId)

export type AccessCredential = { purpose: AccessPurpose; url: string; expiresAt: number; credentialId: string }
export type AccessOptions = { activeSessions: number; maxActiveSessions: number; retryAfter: Record<AccessPurpose, number> }
export type AccessPreview = { purpose: AccessPurpose; receiver: AccessReceiver }

const accessOptions = (value: unknown): value is AccessOptions =>
  record(value) && Object.keys(value).length === 3 && timestamp(value.activeSessions) && value.activeSessions > 0
    && timestamp(value.maxActiveSessions) && value.maxActiveSessions > 0 && record(value.retryAfter)
    && Object.keys(value.retryAfter).length === 2 && timestamp(value.retryAfter.connect) && timestamp(value.retryAfter.transfer)
const accessCredential = (value: unknown, purpose: AccessPurpose): value is AccessCredential =>
  record(value) && Object.keys(value).length === 4 && value.purpose === purpose
    && credentialUrl(value.url, accessPath(purpose)) && isId(value.credentialId)
    && timestamp(value.expiresAt) && value.expiresAt <= 8_640_000_000_000
const accessPreview = (value: unknown): value is AccessPreview =>
  record(value) && Object.keys(value).length === 2 && isAccessPurpose(value.purpose) && isAccessReceiver(value.receiver)
const accessReceipt = (value: unknown): value is { guestId: string; purpose: AccessPurpose } =>
  record(value) && Object.keys(value).length === 2 && isId(value.guestId) && isAccessPurpose(value.purpose)
const accessStatus = (value: unknown): value is { state: AccessState } =>
  record(value) && Object.keys(value).length === 1 && accessStates.some((state) => state === value.state)
const empty = (value: unknown): value is undefined => value === undefined

export const identityApi = {
  session: (signal?: AbortSignal, activity = false, guest?: string) => request('/api/session', session, { signal, activity, guest }),
  sessionStatus: (guest: string, signal: AbortSignal) => request('/api/session/status',
    (value): value is { guestId: string } => record(value) && exactKeys(value, 'guestId') && session(value) && value.guestId === guest,
    { guest, signal, timeoutMs: 5_000 }),
  createSession: () => request('/api/session', session, { method: 'POST' }),
  accessOptions: (guest: string, signal?: AbortSignal) => request('/api/profile-access', accessOptions, { guest, signal }),
  issueAccess: (guest: string, purpose: AccessPurpose) => request('/api/profile-access',
    (value): value is AccessCredential => accessCredential(value, purpose), { guest, method: 'POST', body: { purpose } }),
  revokeAccess: (guest: string, credentialId: string | null) =>
    request('/api/profile-access', empty, { guest, method: 'DELETE', body: { credentialId } }),
  accessPreview: (token: string, signal: AbortSignal) =>
    request('/api/profile-access/preview', accessPreview, { signal, method: 'POST', body: { token } }),
  redeemAccess: (token: string, receiver: AccessReceiver) =>
    request('/api/profile-access/redeem', accessReceipt, { method: 'POST', body: { token, receiver } }),
  accessStatus: (guest: string, credentialId: string, signal: AbortSignal) =>
    request('/api/profile-access/status', accessStatus, { guest, credentialId, signal, timeoutMs: 5_000 }),
}
