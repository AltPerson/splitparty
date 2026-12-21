import { participantName } from '../../../domain/room-names'
import { ApiError } from '../../transport/api'
import type { Membership, RoomDetails } from '../../transport/api'
import { guestSession } from '../../identity/guest-session'
import { addParticipant } from './free-profiles'

export function addRoomParticipant(guest: string, room: Membership, displayName: string) {
  return guestSession.scoped(guest, actor => addParticipant(actor, {
    roomId: room.id, membershipVersion: room.membershipVersion, displayName,
  }))
}

export function isProfileCreationBlocked(error: unknown) {
  return error instanceof ApiError && (error.code === 'roster_full' || error.code === 'profile_creation_finalized')
}

export function uncertainParticipantAddition(details: RoomDetails, normalizedName: string, language: 'uk' | 'en' = 'uk') {
  if (details.participants.some(({ displayName }) => participantName(displayName)?.normalized === normalizedName)) {
    return language === 'en' ? 'A profile with that name is already in the list. We could not confirm who added it.' :
      'Профіль із таким ім’ям уже є в списку. Хто його додав, підтвердити не вдалося.'
  }
  if (language === 'en') return details.room.closedAt === null ? 'There is no profile with that name. You can try again.' : 'The room is closed.'
  return details.room.closedAt === null ? 'Профілю з таким ім’ям немає в списку. Можеш спробувати ще раз.' : 'Кімнату закрито.'
}
