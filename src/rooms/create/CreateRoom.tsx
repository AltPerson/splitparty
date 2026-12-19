import { useNavigate } from 'react-router'
import { useEffect, useRef } from 'react'
import { newRoomLabel } from '../../../domain/room-names'
import { ApiError, isAmbiguousWrite } from '../../api'
import type { Membership } from '../../api'
import { allowanceKey, guestSession, identityChanged, queryClient, roomsKey } from '../../guest-session'
import { useApiCopy, useCopy } from '../../language'
import { createRoom } from '../api/create-room'
import { CreateRoomForm } from '../EntryForm'
import type { CreateRoomInput } from '../EntryForm'
import { isActiveOwnedRoom, readMemberships } from '../memberships'
import { roomPath } from '../navigation'
import { OpenRoomLink, useEntryReconciliation } from '../use-entry-reconciliation'
import { creationAvailabilityKey } from './use-creation-limits'

function invalidateAfterCreation(guest: string) {
  void queryClient.invalidateQueries({ queryKey: roomsKey(guest) })
  void queryClient.invalidateQueries({ queryKey: allowanceKey(guest) })
  void queryClient.invalidateQueries({ queryKey: creationAvailabilityKey })
}

type CreateRoomProps = {
  currentGuest: string | null | undefined
  activeOwned?: Membership
  refetchAllowance: () => void
  refetchAvailability: () => void
  creationUnavailable?: string
}

export function CreateRoom({
  currentGuest, activeOwned, refetchAllowance, refetchAvailability, creationUnavailable,
}: CreateRoomProps) {
  const navigate = useNavigate()
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const entry = useEntryReconciliation(isActiveOwnedRoom)
  // Binding a new session must not render before the parent observes its guest ID.
  const submittedGuest = useRef<string | null>(null)

  useEffect(() => {
    if (currentGuest) refetchAllowance()
  }, [currentGuest, refetchAllowance])

  async function preflight() {
    const sameRoute = entry.routeScope()
    let current = sameRoute
    try {
      const actor = submittedGuest.current ?? await guestSession.ensure()
      const sameGuest = guestSession.feedbackScope(actor)
      current = () => sameRoute() && sameGuest()
      if (!current()) return
      submittedGuest.current = actor

      const existing = (await readMemberships(actor)).find(isActiveOwnedRoom)
      if (!current()) return
      if (!existing) return { actor, current }

      entry.showExisting(existing, current)
    } catch (error) {
      if (!current()) return
      const message = apiMessage(error)
      if (error instanceof ApiError && error.status === 429) {
        entry.limit(message, error.retryAt)
        return
      }
      return { message }
    }
  }

  async function handleCreate(input: CreateRoomInput) {
    const result = await preflight()
    if (!result || 'message' in result) return result?.message

    const { actor, current } = result
    if (!current()) return
    try {
      const { room } = await guestSession.scoped(actor, guest => createRoom(guest, input))
      // A verified guest switch rejects the receipt. Leaving the route only cancels navigation.
      invalidateAfterCreation(actor)
      if (current()) void navigate(roomPath(room.id), { replace: true })
    } catch (error) {
      if (!current()) return
      const recovery = recoverWrite(error, actor)
      if (recovery) await recovery
      if (!current()) return
      const message = apiMessage(error)
      // Membership confirms the room exists, but cannot validate a malformed receipt.
      if (error instanceof ApiError && (error.code === 'network_failure' || error.code === 'active_room_exists')) {
        return { untilConfirmed: message, current }
      }
      return message
    }
  }

  function recoverWrite(error: unknown, actor: string) {
    if (!(error instanceof ApiError)) return
    if (error.code === 'room_creation_budget') refetchAvailability()
    if (error.code === 'room_day_used') {
      refetchAllowance()
      void queryClient.invalidateQueries({ queryKey: roomsKey(actor) })
    }
    if (error.code === 'active_room_exists' || isAmbiguousWrite(error)) {
      return entry.reconcile(actor)
    }
  }

  const guestChanged = submittedGuest.current !== null && currentGuest !== undefined && submittedGuest.current !== currentGuest
  const existing = guestChanged ? undefined : activeOwned ?? entry.found?.room
  const blocked = guestChanged || Boolean(existing || creationUnavailable || entry.blocked)

  function followUp() {
    if (guestChanged) return <p role="status">{apiMessage(identityChanged)}</p>
    if (existing) return null
    if (!creationUnavailable) return entry.followUp
    return <>
      <p role="status">{creationUnavailable}</p>
      {entry.blocked && entry.followUp}
    </>
  }

  return <CreateRoomForm
    parseRoomName={newRoomLabel}
    onCreate={handleCreate}
    onClose={() => void navigate('/', { replace: true })}
    blocked={blocked}
    confirmation={existing && <p role="status">
      {copy('У тебе вже є відкрита кімната.', 'You already have an open room.')}{' '}
      <OpenRoomLink room={existing} current={entry.found?.current} />
    </p>}
    followUp={followUp()}
  />
}
