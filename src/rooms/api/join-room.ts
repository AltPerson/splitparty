import { invitationPageSize } from '../../../domain/invitation-preview'
import type { InvitationPage } from '../../../domain/invitation-preview'
import { participantName } from '../../../domain/room-names'
import {
  ApiError, displayName, exactKeys, isId, optionalParticipantPreview, profile, record, request,
  timestamp as isNonNegativeInteger,
} from '../../transport/api'
import type { PreviewRoom, Profile } from '../../transport/api'

type InvitationCredential = { token: string } | { code: string }
export type ReturnTarget = InvitationCredential | { roomId: string }
export type JoinIdentity = { participantId: string; rosterVersion?: number } | { displayName: string }

type ReturningMember = {
  displayName: string
  membershipVersion: number
  allowed: boolean
  participantCount?: number
  participantPreview?: string[]
  finalized?: boolean
}

type ReturnPreview = { room: PreviewRoom; rosterVersion: number; returning: ReturningMember }

export interface InvitationPreview {
  room: PreviewRoom
  finalized?: true
  activeMember?: boolean
  participantCount: number
  retainedProfileCount?: number
  claimedCount: number
  claimedDisplayNames: string[]
  unclaimedParticipants: Profile[]
  rosterVersion?: number
  returning?: ReturningMember
}

export async function previewInvitation(guest: string, credential: ReturnTarget, signal?: AbortSignal): Promise<InvitationPreview> {
  function acceptsPreview(value: unknown): value is InvitationPreview | ReturnPreview {
    // A former-room link must authorize this return. Codes and tokens can also explain a denial.
    if ('roomId' in credential) {
      return isReturnPreview(value) && value.room.id === credential.roomId && value.returning.allowed
    }
    return isRosterPreview(value) || isReturnPreview(value)
  }

  const preview = await request('/api/invitations/preview', acceptsPreview, {
    guest, method: 'POST', body: { ...credential, versioned: true }, signal, includeMembership: true,
  })
  if ('participantCount' in preview) return preview
  return { ...preview, participantCount: 0, claimedCount: 0, claimedDisplayNames: [], unclaimedParticipants: [] }
}

function isPreviewRoom(value: unknown): value is PreviewRoom {
  return record(value) && exactKeys(value, 'id', 'name') && isId(value.id) && displayName(value.name)
}

function isReturnPreview(value: unknown): value is ReturnPreview {
  if (!record(value) || !exactKeys(value, 'room', 'returning', 'rosterVersion')) return false
  if (!isPreviewRoom(value.room) || !isNonNegativeInteger(value.rosterVersion)) return false

  const member = value.returning
  if (!record(member) || !exactKeys(member, 'displayName', 'membershipVersion', 'allowed',
    ...(member.participantCount === undefined ? [] : ['participantCount']),
    ...(member.participantPreview === undefined ? [] : ['participantPreview']),
    ...(member.finalized === undefined ? [] : ['finalized']))) return false

  return displayName(member.displayName) && isNonNegativeInteger(member.membershipVersion) &&
    typeof member.allowed === 'boolean' &&
    (member.participantCount === undefined || isNonNegativeInteger(member.participantCount)) &&
    optionalParticipantPreview(member.participantCount, member.participantPreview) &&
    (member.finalized === undefined || typeof member.finalized === 'boolean')
}

type RosterHeader = Pick<InvitationPreview, 'room' | 'participantCount' | 'claimedCount'>

function hasRosterHeader(value: unknown): value is RosterHeader & Record<string, unknown> {
  return record(value) && isPreviewRoom(value.room) &&
    isNonNegativeInteger(value.participantCount) && isNonNegativeInteger(value.claimedCount) &&
    value.claimedCount <= value.participantCount
}

function isUnclaimedProfile(value: unknown): value is Profile {
  return record(value) && exactKeys(value, 'id', 'displayName') && isId(value.id) && displayName(value.displayName)
}

function hasUniqueNamesAndIds(claimed: string[], unclaimed: Profile[]) {
  const names = [...claimed, ...unclaimed.map(({ displayName }) => displayName)]
  return new Set(names.map(name => participantName(name)?.normalized)).size === names.length &&
    new Set(unclaimed.map(({ id }) => id)).size === unclaimed.length
}

function isFirstClaimedPage(names: unknown, claimedCount: number): names is string[] {
  return Array.isArray(names) && names.length === Math.min(invitationPageSize, claimedCount) && names.every(displayName)
}

function isRosterPreview(value: unknown): value is InvitationPreview {
  if (!hasRosterHeader(value)) return false
  if (value.finalized !== undefined && value.finalized !== true) return false
  if (value.activeMember !== undefined && typeof value.activeMember !== 'boolean') return false
  if (value.rosterVersion !== undefined && !isNonNegativeInteger(value.rosterVersion)) return false
  if (value.retainedProfileCount !== undefined &&
    (!isNonNegativeInteger(value.retainedProfileCount) || value.retainedProfileCount < value.participantCount)) return false

  if (!exactKeys(value, 'room', 'participantCount', 'claimedCount', 'claimedDisplayNames', 'unclaimedParticipants',
    ...(value.finalized ? ['finalized'] : []),
    ...(value.activeMember === undefined ? [] : ['activeMember']),
    ...(value.retainedProfileCount === undefined ? [] : ['retainedProfileCount']),
    ...(value.rosterVersion === undefined ? [] : ['rosterVersion']))) return false

  const { claimedDisplayNames, unclaimedParticipants, participantCount, claimedCount } = value
  return isFirstClaimedPage(claimedDisplayNames, claimedCount) && Array.isArray(unclaimedParticipants) &&
    unclaimedParticipants.length === Math.min(invitationPageSize, participantCount - claimedCount) &&
    unclaimedParticipants.every(isUnclaimedProfile) && hasUniqueNamesAndIds(claimedDisplayNames, unclaimedParticipants)
}

type InvitationContinuation = { room: PreviewRoom } & InvitationPage & (
  | { group: 'claimed'; claimedDisplayNames: string[]; unclaimedParticipants?: never }
  | { group: 'unclaimed'; unclaimedParticipants: Profile[]; claimedDisplayNames?: never }
)

function nextPage(preview: InvitationPreview, group: InvitationPage['group']): InvitationPage {
  const { participantCount, claimedCount, rosterVersion } = preview
  const offset = group === 'claimed' ? preview.claimedDisplayNames.length : preview.unclaimedParticipants.length
  return { group, offset, participantCount, claimedCount, rosterVersion }
}

export function loadInvitationPage({ guest, credential, preview, group, signal }: {
  guest: string
  credential: InvitationCredential
  preview: InvitationPreview
  group: InvitationPage['group']
  signal: AbortSignal
}) {
  const page = nextPage(preview, group)
  return request('/api/invitations/preview',
    (value): value is InvitationContinuation => matchesPage(value, page, preview.room),
    { guest, method: 'POST', body: { ...credential, page }, signal })
}

function matchesPage(value: unknown, page: InvitationPage, room: PreviewRoom): value is InvitationContinuation {
  if (!hasRosterHeader(value) || value.room.id !== room.id || value.room.name !== room.name) return false
  if (value.group !== page.group || value.offset !== page.offset || value.rosterVersion !== page.rosterVersion ||
    value.claimedCount !== page.claimedCount || value.participantCount !== page.participantCount) return false

  const claimed = page.group === 'claimed'
  const field = claimed ? 'claimedDisplayNames' : 'unclaimedParticipants'
  const count = claimed ? page.claimedCount : page.participantCount - page.claimedCount
  if (page.offset <= 0 || page.offset % invitationPageSize !== 0 || page.offset >= count) return false
  if (!exactKeys(value, 'room', 'participantCount', 'claimedCount', 'offset', 'group', field,
    ...(page.rosterVersion === undefined ? [] : ['rosterVersion']))) return false

  const entries = value[field]
  if (!Array.isArray(entries) || entries.length !== Math.min(invitationPageSize, count - page.offset)) return false
  if (claimed) return entries.every(displayName) && hasUniqueNamesAndIds(entries, [])
  return entries.every(isUnclaimedProfile) && hasUniqueNamesAndIds([], entries)
}

export function appendInvitationPage(current: InvitationPreview, page: InvitationContinuation): InvitationPreview {
  if (!matchesPage(page, nextPage(current, page.group), current.room)) throw new ApiError(200, 'invalid_response')
  const claimedDisplayNames = [...current.claimedDisplayNames, ...(page.claimedDisplayNames ?? [])]
  const unclaimedParticipants = [...current.unclaimedParticipants, ...(page.unclaimedParticipants ?? [])]
  if (!hasUniqueNamesAndIds(claimedDisplayNames, unclaimedParticipants)) throw new ApiError(200, 'invalid_response')
  return { ...current, claimedDisplayNames, unclaimedParticipants }
}

type JoinReceipt = { roomId: string; participantId: string }

function isJoinReceipt(value: unknown): value is JoinReceipt {
  return record(value) && isId(value.roomId) && isId(value.participantId)
}

function validNameConflict(value: unknown, submitted: unknown): value is NonNullable<ApiError['nameConflict']> {
  return record(value) && displayName(value.displayName) &&
    participantName(value.displayName)?.normalized === participantName(submitted)?.normalized &&
    (value.claimed === true && exactKeys(value, 'displayName', 'claimed') ||
      value.claimed === false && isId(value.id) && (exactKeys(value, 'displayName', 'claimed', 'id') ||
        exactKeys(value, 'displayName', 'claimed', 'id', 'rosterVersion') && isNonNegativeInteger(value.rosterVersion)))
}

export function joinRoom(guest: string, credential: InvitationCredential, identity: JoinIdentity) {
  function matchesJoin(value: unknown): value is JoinReceipt {
    return isJoinReceipt(value) && ('displayName' in identity || value.participantId === identity.participantId)
  }
  return request('/api/invitations/join', matchesJoin, {
    guest, method: 'POST', body: { ...credential, ...identity },
    errorDetails(status, error) {
      const nameConflict = status === 409 && error.code === 'name_taken' && 'displayName' in identity &&
        validNameConflict(error.profile, identity.displayName) ? error.profile : undefined
      return { nameConflict }
    },
  })
}

export function restoreMembership(guest: string, credential: ReturnTarget, versions: {
  membershipVersion: number
  rosterVersion: number
}) {
  const { membershipVersion, rosterVersion } = versions
  return request('/api/invitations/restore', isJoinReceipt, {
    guest, method: 'POST', body: { ...credential, membershipVersion, rosterVersion },
  })
}

export type ProfileInvitationPreview = {
  room: PreviewRoom
  finalized?: boolean
  profile: Profile
  claimedCount: number
  claimedDisplayNames: string[]
}

function isProfileInvitationPreview(value: unknown): value is ProfileInvitationPreview {
  return record(value) && record(value.room) && isId(value.room.id) && typeof value.room.name === 'string' &&
    profile(value.profile) && (value.finalized === undefined || typeof value.finalized === 'boolean') &&
    isNonNegativeInteger(value.claimedCount) && isFirstClaimedPage(value.claimedDisplayNames, value.claimedCount)
}

type ProfileInvitation = { guest: string; profileToken: string }

export function previewProfileInvitation({ guest, profileToken }: ProfileInvitation, signal: AbortSignal) {
  return request('/api/invitations/preview', isProfileInvitationPreview, {
    guest, method: 'POST', body: { profileToken }, signal,
  })
}

export function redeemProfileInvitation({ guest, profileToken }: ProfileInvitation) {
  return request('/api/invitations/join', isJoinReceipt, { guest, method: 'POST', body: { profileToken } })
}
