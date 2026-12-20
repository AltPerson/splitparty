import { useState } from 'react'
import { useApiCopy, useCopy, useLanguage } from '../language'
import { newParticipantName } from '../../domain/room-names'
import { ApiError, isAmbiguousWrite, sameRoomViewer } from '../api'
import type { RefreshOverview, RoomDetails, RoomOverview } from '../api'
import type { ParticipantView } from '../participant-label'
import { queryClient, roomKey } from '../guest-session'
import { addRoomParticipant, isProfileCreationBlocked, uncertainParticipantAddition } from '../rooms/api/participant-addition'

export function presentPerson({ id, displayName, claimed, membershipState }: RoomDetails['participants'][number]): ParticipantView {
  const departed = membershipState === 'left' || membershipState === 'kicked'
  return { id, name: displayName, claimed, departed, role: departed ? 'Вже не в кімнаті' : claimed ? 'У кімнаті' : 'Вільний профіль' }
}

export function useExpenseParticipants({ guest, data, refreshRoom, openedRoom, intentAtReview, pendingMissing, unavailable, mounted }: {
  guest: string; data: RoomOverview; refreshRoom: RefreshOverview; openedRoom: RoomDetails['room']
  intentAtReview: { current: RoomDetails['room'] }; pendingMissing: boolean; unavailable: string; mounted: { current: boolean }
}) {
  const { room } = data
  const language = useLanguage()
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const confirmedProfileReadFailed = copy('Людину додано, але список не оновився. Натисни «Додати» ще раз, щоб перевірити список.',
    'Person added, but the list did not refresh. Select Add again to check the list.')
  const [profileReview, setProfileReview] = useState<{ name: string; confirmedId?: string }>()

  async function addPerson(name: string) {
    if (data.finalizedCount > 0) throw new Error(apiMessage(new ApiError(409, 'profile_creation_finalized')))
    const profile = newParticipantName(name)
    if (!profile || pendingMissing || unavailable) throw new Error(unavailable || copy("Перевір ім’я.", "Check the name."))
    const verifyScope = (details: RoomDetails) => {
      if (!mounted.current || !sameRoomViewer(openedRoom, details.room) || details.room.closedAt !== null) {
        throw new Error(apiMessage(new ApiError(409, 'membership_changed')))
      }
    }
    function confirmedProfile(details: RoomDetails, id: string) {
      verifyScope(details)
      intentAtReview.current = details.room
      const person = details.participants.find((participant) => participant.id === id)
      if (!person) throw new Error(copy("Список людей змінився. Цього профілю вже немає в кімнаті.", "The participant list has changed. This profile is no longer in the room."))
      const participant = presentPerson(person)
      if (participant.departed) throw new Error(copy("Список людей змінився. Цей профіль більше не бере участі в кімнаті.", "The participant list has changed. This profile is no longer taking part in the room."))
      return participant
    }
    if (profileReview) {
      let details: RoomDetails
      try { details = await refreshRoom() }
      catch (failure) {
        throw new Error(profileReview.confirmedId ? confirmedProfileReadFailed : apiMessage(failure), { cause: failure })
      }
      verifyScope(details)
      setProfileReview(undefined)
      if (profileReview.confirmedId && profileReview.name === profile.normalized) {
        return confirmedProfile(details, profileReview.confirmedId)
      }
      throw new Error(profileReview.confirmedId
        ? copy("Список людей оновлено. Перевір ім’я перед наступною дією.", "The participant list has been refreshed. Check the name before continuing.")
        : uncertainParticipantAddition(details, profileReview.name, language))
    }
    let person: Awaited<ReturnType<typeof addRoomParticipant>>
    try {
      person = await addRoomParticipant(guest, room, profile.display)
    } catch (failure) {
      if (!mounted.current) throw failure
      if (isAmbiguousWrite(failure)) {
        let details: RoomDetails
        try { details = await refreshRoom() }
        catch {
          if (mounted.current) setProfileReview({ name: profile.normalized })
          throw new Error(copy("Не вдалося підтвердити додавання чи оновити список. Перед наступною спробою перевір людей у кімнаті.", "Could not confirm the addition or refresh the list. Check the participants before trying again."), { cause: failure })
        }
        throw new Error(uncertainParticipantAddition(details, profile.normalized, language), { cause: failure })
      }
      if (isProfileCreationBlocked(failure) || (failure instanceof ApiError && failure.code === 'name_taken')) {
        await Promise.allSettled([refreshRoom()])
      }
      throw new Error(apiMessage(failure), { cause: failure })
    }
    if (!mounted.current) throw new Error(apiMessage(new ApiError(409, 'membership_changed')))
    await queryClient.cancelQueries({ queryKey: roomKey(guest, room.id), exact: true })
    let details: RoomDetails
    try {
      if (!mounted.current) throw new ApiError(409, 'membership_changed')
      details = await refreshRoom()
    } catch (failure) {
      if (!mounted.current || failure instanceof ApiError && ['identity_changed', 'membership_changed'].includes(failure.code)) throw failure
      setProfileReview({ name: profile.normalized, confirmedId: person.id })
      throw new Error(confirmedProfileReadFailed, { cause: failure })
    }
    return confirmedProfile(details, person.id)
  }

  return { reviewingAddition: Boolean(profileReview), addPerson }
}
