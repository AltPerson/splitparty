import { invitationPageSize } from '../../../domain/invitation-preview'
import type { InvitationPage } from '../../../domain/invitation-preview'
import { participantName } from '../../../domain/room-names'
import { ApiError, displayName, exactKeys, isId, optionalParticipantPreview, profile, record, request, timestamp } from '../../api'
import type { PreviewRoom, Profile } from '../../api'

export type ProfileInvitationPreview = {
  room: PreviewRoom
  finalized?: boolean
  profile: Profile
  claimedCount: number
  claimedDisplayNames: string[]
}
export interface InvitationPreview {
  finalized?: true
  activeMember?: boolean
  room: PreviewRoom
  participantCount: number
  retainedProfileCount?: number
  claimedCount: number
  claimedDisplayNames: string[]
  unclaimedParticipants: Profile[]
  rosterVersion?: number
  returning?: { displayName: string; membershipVersion: number; allowed: boolean; participantCount?: number; participantPreview?: string[]; finalized?: boolean }
}
type InvitationContinuation = Pick<InvitationPreview, 'room'> & InvitationPage & (
  | { group: 'claimed'; claimedDisplayNames: string[]; unclaimedParticipants?: never }
  | { group: 'unclaimed'; unclaimedParticipants: Profile[]; claimedDisplayNames?: never }
)
export type InvitationCredential = { token: string } | { code: string }
export type ReturnTarget = InvitationCredential | { roomId: string }
export type JoinIdentity = { participantId: string; rosterVersion?: number } | { displayName: string }

function previewHeader(value: unknown): value is Record<string, unknown> & Pick<InvitationPreview, 'room' | 'participantCount' | 'claimedCount'> {
  return record(value) && record(value.room) && exactKeys(value.room, 'id', 'name') && isId(value.room.id) &&
    displayName(value.room.name) && timestamp(value.participantCount) && timestamp(value.claimedCount) &&
    value.claimedCount <= value.participantCount
}
const freeProfile = (value: unknown): value is Profile =>
  record(value) && exactKeys(value, 'id', 'displayName') && isId(value.id) && displayName(value.displayName)
function uniquePreviewNames(claimed: string[], unclaimed: Profile[]) {
  const names = [...claimed, ...unclaimed.map(({ displayName }) => displayName)]
  return new Set(names.map((name) => participantName(name)?.normalized)).size === names.length &&
    new Set(unclaimed.map(({ id }) => id)).size === unclaimed.length
}
function preview(value: unknown): value is InvitationPreview {
  return previewHeader(value) && (value.finalized === undefined || value.finalized === true) && (value.retainedProfileCount === undefined ||
    timestamp(value.retainedProfileCount) && value.retainedProfileCount >= value.participantCount) &&
    (value.rosterVersion === undefined || timestamp(value.rosterVersion)) &&
    (value.activeMember === undefined || typeof value.activeMember === 'boolean') &&
    exactKeys(value, 'room', 'participantCount', 'claimedCount', 'claimedDisplayNames', 'unclaimedParticipants',
      ...(value.finalized ? ['finalized'] : []),
      ...(value.activeMember === undefined ? [] : ['activeMember']),
      ...(value.retainedProfileCount === undefined ? [] : ['retainedProfileCount']),
      ...(value.rosterVersion === undefined ? [] : ['rosterVersion'])) &&
    Array.isArray(value.claimedDisplayNames) && value.claimedDisplayNames.length === Math.min(invitationPageSize, value.claimedCount) &&
    value.claimedDisplayNames.every(displayName) && Array.isArray(value.unclaimedParticipants) &&
    value.unclaimedParticipants.length === Math.min(invitationPageSize, value.participantCount - value.claimedCount) &&
    value.unclaimedParticipants.every(freeProfile) && uniquePreviewNames(value.claimedDisplayNames, value.unclaimedParticipants)
}

function returnPreview(value: unknown): value is Pick<InvitationPreview, 'room' | 'returning' | 'rosterVersion'> {
  return record(value) && exactKeys(value, 'room', 'returning', 'rosterVersion') &&
    record(value.room) && exactKeys(value.room, 'id', 'name') && isId(value.room.id) && displayName(value.room.name) &&
    timestamp(value.rosterVersion) && record(value.returning) && exactKeys(value.returning, 'displayName', 'membershipVersion', 'allowed',
      ...(value.returning.participantCount === undefined ? [] : ['participantCount']),
      ...(value.returning.participantPreview === undefined ? [] : ['participantPreview']),
      ...(value.returning.finalized === undefined ? [] : ['finalized'])) &&
    displayName(value.returning.displayName) && timestamp(value.returning.membershipVersion) && typeof value.returning.allowed === 'boolean' &&
    (value.returning.participantCount === undefined || timestamp(value.returning.participantCount)) &&
    optionalParticipantPreview(value.returning.participantCount, value.returning.participantPreview) &&
    (value.returning.finalized === undefined || typeof value.returning.finalized === 'boolean')
}
function continuation(value: unknown, page: InvitationPage, room: PreviewRoom): value is InvitationContinuation {
  if (!previewHeader(value) || value.room.id !== room.id || value.room.name !== room.name || value.group !== page.group ||
    value.offset !== page.offset || value.claimedCount !== page.claimedCount || value.participantCount !== page.participantCount ||
    value.rosterVersion !== page.rosterVersion) return false
  const claimed = page.group === 'claimed'
  const field = claimed ? 'claimedDisplayNames' : 'unclaimedParticipants'
  const count = claimed ? page.claimedCount : page.participantCount - page.claimedCount
  const entries = value[field]
  return page.offset > 0 && page.offset % invitationPageSize === 0 && page.offset < count &&
    exactKeys(value, 'room', 'participantCount', 'claimedCount', 'offset', 'group', field,
      ...(page.rosterVersion === undefined ? [] : ['rosterVersion'])) &&
    Array.isArray(entries) && entries.length === Math.min(invitationPageSize, count - page.offset) &&
    (claimed ? entries.every(displayName) && uniquePreviewNames(entries, []) :
      entries.every(freeProfile) && uniquePreviewNames([], entries))
}
export function appendInvitationPage(current: InvitationPreview, page: InvitationContinuation): InvitationPreview {
  const { room, participantCount, claimedCount, rosterVersion } = current
  const offset = page.group === 'claimed' ? current.claimedDisplayNames.length : current.unclaimedParticipants.length
  if (!continuation(page, { group: page.group, offset, participantCount, claimedCount, rosterVersion }, room)) {
    throw new ApiError(200, 'invalid_response')
  }
  const claimedDisplayNames = [...current.claimedDisplayNames, ...(page.claimedDisplayNames ?? [])]
  const unclaimedParticipants = [...current.unclaimedParticipants, ...(page.unclaimedParticipants ?? [])]
  if (!uniquePreviewNames(claimedDisplayNames, unclaimedParticipants)) throw new ApiError(200, 'invalid_response')
  return { ...current, claimedDisplayNames, unclaimedParticipants }
}
const joined = (value: unknown): value is { roomId: string; participantId: string } =>
  record(value) && isId(value.roomId) && isId(value.participantId)

export const previewProfileInvitation = (guest: string, profileToken: string, signal: AbortSignal) =>
  request('/api/invitations/preview', (value): value is ProfileInvitationPreview =>
    record(value) && record(value.room) && isId(value.room.id) && typeof value.room.name === 'string' && profile(value.profile) &&
    (value.finalized === undefined || typeof value.finalized === 'boolean') &&
    timestamp(value.claimedCount) && Array.isArray(value.claimedDisplayNames) && value.claimedDisplayNames.every(displayName) &&
    value.claimedDisplayNames.length === Math.min(invitationPageSize, value.claimedCount),
  { guest, method: 'POST', body: { profileToken }, signal })

export const redeemProfileInvitation = (guest: string, profileToken: string) =>
  request('/api/invitations/join', joined, { guest, method: 'POST', body: { profileToken } })

export const previewInvitation = async (guest: string, credential: ReturnTarget, signal?: AbortSignal): Promise<InvitationPreview> => {
  const value = await request('/api/invitations/preview',
    (item): item is InvitationPreview | Pick<InvitationPreview, 'room' | 'returning' | 'rosterVersion'> =>
      'roomId' in credential
        ? returnPreview(item) && item.room.id === credential.roomId && item.returning?.allowed === true
        : preview(item) || returnPreview(item), { guest, method: 'POST', body: { ...credential, versioned: true }, signal, includeMembership: true })
  return 'participantCount' in value ? value : {
    ...value, participantCount: 0, claimedCount: 0, claimedDisplayNames: [], unclaimedParticipants: [],
  }
}

export const previewInvitationPage = (guest: string, credential: InvitationCredential, page: InvitationPage, room: PreviewRoom, signal: AbortSignal) =>
  request('/api/invitations/preview', (value): value is InvitationContinuation => continuation(value, page, room),
    { guest, method: 'POST', body: { ...credential, page }, signal })

export const joinRoom = (guest: string, credential: InvitationCredential, identity: JoinIdentity) =>
  request('/api/invitations/join', joined, { guest, method: 'POST', body: { ...credential, ...identity } })

export const restoreMembership = (guest: string, credential: ReturnTarget, membershipVersion: number, rosterVersion: number) =>
  request('/api/invitations/restore', joined, { guest, method: 'POST', body: { ...credential, membershipVersion, rosterVersion } })
