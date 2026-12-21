import { isAmbiguousWrite, profile, record, request } from '../../transport/api'
import type { Profile } from '../../transport/api'

// Free-profile snapshots do not identify who changed the profile.
export type FreeProfileChange = ['add', name: string] | ['rename', id: string, name: string] | ['remove', id: string]
const localProfileChanges = new Map<string, Map<symbol, number>>()
const profileChangeKey = (guest: string, room: string, change: FreeProfileChange) => JSON.stringify([guest, room, ...change])

export function recentlyChangedFreeProfile(guest: string, room: string, change: FreeProfileChange) {
  const attempts = localProfileChanges.get(profileChangeKey(guest, room, change))
  return attempts !== undefined && Array.from(attempts.values()).some(expiry => expiry > Date.now())
}

async function trackFreeProfileChange<T>(guest: string, room: string, change: FreeProfileChange, write: () => Promise<T>) {
  const now = Date.now()
  for (const [key, attempts] of localProfileChanges) {
    for (const [id, expiry] of attempts) if (expiry <= now) attempts.delete(id)
    if (!attempts.size) localProfileChanges.delete(key)
  }
  const key = profileChangeKey(guest, room, change)
  const attempts = localProfileChanges.get(key) ?? new Map<symbol, number>()
  const attempt = Symbol()
  attempts.set(attempt, now + 30_000)
  localProfileChanges.set(key, attempts)
  try { return await write() }
  catch (error) {
    // A definite refusal cannot explain a later snapshot. A lost response may.
    if (!isAmbiguousWrite(error)) attempts.delete(attempt)
    throw error
  }
}

const unclaimed = (value: unknown): value is Profile & { claimed: false } =>
  profile(value) && 'claimed' in value && value.claimed === false

type ProfileVersion = {
  roomId: string
  participantId: string
  actorVersion: number
  rosterVersion: number
}

export function addParticipant(guest: string, input: { roomId: string; displayName: string; membershipVersion?: number }) {
  const { roomId, displayName, membershipVersion } = input
  return trackFreeProfileChange(guest, roomId, ['add', displayName], () =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/participants`, unclaimed, {
      guest, method: 'POST', body: { displayName, membershipVersion },
    }))
}

export function renameProfile(guest: string, input: ProfileVersion & { displayName: string }) {
  const { roomId, participantId, actorVersion, rosterVersion, displayName } = input
  function matchesRename(value: unknown): value is { participantId: string; displayName: string } {
    return record(value) && value.participantId === participantId && value.displayName === displayName
  }
  return trackFreeProfileChange(guest, roomId, ['rename', participantId, displayName], () =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/rename-profile`, matchesRename, {
      guest, method: 'POST', body: { participantId, actorVersion, rosterVersion, displayName },
    }))
}

export function removeProfile(guest: string, { roomId, participantId, actorVersion, rosterVersion }: ProfileVersion) {
  function matchesRemoval(value: unknown): value is { participantId: string } {
    return record(value) && value.participantId === participantId
  }
  return trackFreeProfileChange(guest, roomId, ['remove', participantId], () =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/remove-profile`, matchesRemoval, {
      guest, method: 'POST', body: { participantId, actorVersion, rosterVersion },
    }))
}
