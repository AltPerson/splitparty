import { clearAttempt } from './expense-attempt'
import { useApiCopy, useCopy } from './language'
import { useRef, useState } from 'react'
import { api, ApiError, isAmbiguousWrite } from './api'
import type { RoomDetails } from './api'
import { allowanceKey, formerRoomsKey, guestSession, queryClient, roomKey, roomsKey } from './guest-session'
import { Participants } from './participants'
import { MembershipControl } from './rooms/MembershipControl'
import { RenameFreeProfile } from './rooms/FreeProfiles'
import { ProfileInvitationButton } from './rooms/ProfileInvitationButton'
import { Sheet } from './ui'

type Refresh = () => Promise<RoomDetails>

export function RoomPeople({ data, guest, refresh, finalized }: { data: RoomDetails; guest: string; refresh: Refresh; finalized: boolean }) {
  const { room, participants } = data
  type Participant = RoomDetails['participants'][number]

  function role(person: Participant) {
    if (person.id === room.participantId && room.isOrganizer) return 'Організатор'
    if (person.membershipState === 'left') return 'Вийшов із кімнати'
    if (person.membershipState === 'kicked') return 'Видалено з кімнати'
    return person.claimed ? 'У кімнаті' : 'Вільний профіль'
  }

  function memberAction(person: Participant) {
    if (person.membershipState === 'kicked') {
      if (!person.returnGranted) return 'grant'
      return person.canRevokeReturn ? 'revoke' : null
    }
    return room.isOrganizer && person.membershipState === 'active' ? 'kick' : null
  }

  function actions({ id }: { id: string }) {
    const person = participants.find(participant => participant.id === id)
    if (!person || id === room.participantId || person.membershipVersion === undefined ||
      room.membershipVersion === undefined || room.rosterVersion === undefined) return null

    const subject = { subjectId: id, subjectVersion: person.membershipVersion, name: person.displayName }
    const refreshRoster = () => void refresh().catch(() => undefined)
    if (!person.claimed) return <div className="profile-actions">
      {finalized && <ProfileInvitationButton guest={guest} roomId={room.id} profile={person} />}
      <RenameFreeProfile guest={guest} room={room} subject={person} refresh={refresh} />
      {person.canRemove && <MembershipControl guest={guest} room={room} finished={refreshRoster}
        subject={{ ...subject, action: 'remove-profile' }} />}
    </div>

    const action = memberAction(person)
    return action && <MembershipControl guest={guest} room={room} finished={refreshRoster} subject={{ ...subject, action }} />
  }

  const roster = participants.map(person => ({
    id: person.id, name: person.displayName, claimed: person.claimed, role: role(person),
  }))
  return <Participants highlightViewer viewer={room.participantId} roster={roster}
    actions={room.closedAt === null ? actions : undefined} />
}

export function DeleteRoomDialog({ guest, id, onClose, onAccepted }: {
  guest: string; id: string; onClose: () => void; onAccepted: () => void
}) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const [state, setState] = useState<'confirm' | 'unknown' | 'pending' | 'gone'>('confirm')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const locked = useRef(false)
  async function submit() {
    if (locked.current || state === 'gone') return
    locked.current = true
    setBusy(true)
    setError('')
    const current = guestSession.feedbackScope(guest)
    try {
      const result = state === 'confirm'
        ? (await guestSession.scoped(guest, actor => api.deleteRoom(actor, id))).purgePending ? 'pending' : 'gone'
        : (await guestSession.scoped(guest, actor => api.deletionState(actor, id))).state
      if (!current()) return
      if (result === 'available') {
        setState('confirm')
        setError(copy("Кімната ще доступна. Можеш підтвердити видалення ще раз.", "The room is still available. You can confirm deletion again."))
      } else {
        setState(result)
        if (state !== 'pending') {
          clearAttempt(guest, id)
          onAccepted()
          await Promise.all([roomKey(guest, id), roomsKey(guest)].map(queryKey => queryClient.cancelQueries({queryKey})))
          if (!current()) return
          queryClient.removeQueries({queryKey:roomKey(guest,id)})
          queryClient.setQueryData<Awaited<ReturnType<typeof api.rooms>>>(roomsKey(guest), old =>
            old && {rooms: old.rooms.filter(room => room.id !== id)})
          for (const queryKey of [roomsKey(guest), formerRoomsKey(guest), allowanceKey(guest)]) {
            void queryClient.invalidateQueries({queryKey})
          }
        }
      }
    } catch (failure) {
      if (!current()) return
      if (state === 'confirm' && (isAmbiguousWrite(failure) || failure instanceof ApiError && failure.status === 404)) setState('unknown')
      setError(apiMessage(failure))
    } finally {
      setBusy(false)
      locked.current = false
    }
  }
  const accepted = state === 'pending' || state === 'gone'
  return <Sheet title={copy("Видалити кімнату?", "Delete room?")} closingDisabled={busy} onClose={onClose}>
    {cancel => <div className="form-stack">
      {accepted ? <p role="status">{state === 'gone' ? copy("Дані кімнати повністю видалено.", "Room data has been deleted.") : copy("Кімната вже недоступна. Видалення даних триває.", "The room is unavailable. Data deletion is still in progress.")}</p> :
        <p>{copy("Кімната, витрати й розрахунки зникнуть для всіх. Відновити їх неможливо. Ліміт створення оновиться у звичайний час.", "The room, expenses and balances will be permanently deleted for everyone. Your creation limit will reset at the usual time.")}</p>}
      {error && <p role="alert" className="field-error">{error}</p>}
      <div className="confirm-actions">
        <button className="button soft" type="button" onClick={cancel} disabled={busy}>{accepted ? copy("Готово", "Done") : copy("Скасувати", "Cancel")}</button>
        {state !== 'gone' && <button className={state === 'confirm' ? 'button danger-action' : 'button soft'} type="button"
          onClick={() => void submit()} disabled={busy} aria-busy={busy || undefined}>{state === 'confirm' ? copy("Видалити кімнату", "Delete room") : copy("Перевірити стан", "Check status")}</button>}
      </div>
    </div>}
  </Sheet>
}
