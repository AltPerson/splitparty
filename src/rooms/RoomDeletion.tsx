import { createContext, useContext, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ApiError, isAmbiguousWrite } from '../api'
import type { Membership } from '../api'
import type { ListedMembership } from './api/room-lists'
import { clearAttempt } from '../expense-attempt'
import { allowanceKey, formerRoomsKey, guestSession, queryClient, roomKey, roomsKey } from '../guest-session'
import { useApiCopy, useCopy } from '../language'
import { Icon, Sheet } from '../ui'
import { deleteRoom, readDeletionState } from './api/delete-room'

const DeleteRoomContext = createContext<(roomId: string) => void>(() => {})

export function DeleteRoomButton({ room }: { room: Pick<Membership, 'id' | 'isOrganizer'> }) {
  const copy = useCopy()
  const open = useContext(DeleteRoomContext)
  if (!room.isOrganizer) return null
  const label = copy('Видалити кімнату', 'Delete room')
  return <button className="icon-button lifecycle-trigger lifecycle-delete" type="button" title={label}
    aria-label={label} aria-haspopup="dialog" onClick={() => open(room.id)}><Icon name="trash" size={18} /></button>
}

// Keep the receipt visible when accepting deletion replaces the room screen with the landing page.
export function RoomDeletion({ guest, children, onAccepted }: {
  guest: string | null; children: ReactNode; onAccepted: (roomId: string) => void
}) {
  const [target, setTarget] = useState<{ guest: string; roomId: string }>()

  function open(roomId: string) {
    if (guest) setTarget({ guest, roomId })
  }

  return <>
    <DeleteRoomContext.Provider value={open}>{children}</DeleteRoomContext.Provider>
    {target && target.guest === guest && <DeleteRoomDialog key={guest + target.roomId}
      guest={guest} roomId={target.roomId} onClose={() => setTarget(undefined)} onAccepted={onAccepted} />}
  </>
}

type DeletionStep = 'confirm' | 'unknown' | 'pending' | 'gone'

function DeleteRoomDialog({ guest, roomId, onClose, onAccepted }: {
  guest: string; roomId: string; onClose: () => void; onAccepted: (roomId: string) => void
}) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const [step, setStep] = useState<DeletionStep>('confirm')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const locked = useRef(false)
  const confirming = step === 'confirm'
  const accepted = step === 'pending' || step === 'gone'

  async function resolveDeletion(actor: string) {
    if (!confirming) {
      const { state } = await readDeletionState(actor, roomId)
      return state
    }
    const { purgePending } = await deleteRoom(actor, roomId)
    return purgePending ? 'pending' : 'gone'
  }

  async function acceptDeletion(isCurrent: () => boolean) {
    clearAttempt(guest, roomId)
    onAccepted(roomId)
    const detail = roomKey(guest, roomId)
    const list = roomsKey(guest)
    await Promise.all([detail, list].map(queryKey => queryClient.cancelQueries({ queryKey })))
    if (!isCurrent()) return

    queryClient.removeQueries({ queryKey: detail })
    queryClient.setQueryData<{ rooms: ListedMembership[] }>(list, old =>
      old && { rooms: old.rooms.filter(room => room.id !== roomId) })
    for (const queryKey of [list, formerRoomsKey(guest), allowanceKey(guest)]) {
      void queryClient.invalidateQueries({ queryKey })
    }
  }

  async function handleSubmit() {
    if (locked.current || step === 'gone') return
    locked.current = true
    setBusy(true)
    setError('')
    const isCurrent = guestSession.feedbackScope(guest)
    try {
      const outcome = await guestSession.scoped(guest, resolveDeletion)
      if (!isCurrent()) return
      if (outcome === 'available') {
        setStep('confirm')
        setError(copy('Кімната ще доступна. Можеш підтвердити видалення ще раз.', 'The room is still available. You can confirm deletion again.'))
        return
      }

      setStep(outcome)
      if (!accepted) await acceptDeletion(isCurrent)
    } catch (failure) {
      if (!isCurrent()) return
      const missing = failure instanceof ApiError && failure.status === 404
      if (confirming && (missing || isAmbiguousWrite(failure))) setStep('unknown')
      setError(apiMessage(failure))
    } finally {
      setBusy(false)
      locked.current = false
    }
  }

  const message = step === 'gone'
    ? copy('Дані кімнати повністю видалено.', 'Room data has been deleted.')
    : copy('Кімната вже недоступна. Видалення даних триває.', 'The room is unavailable. Data deletion is still in progress.')
  return <Sheet title={copy('Видалити кімнату?', 'Delete room?')} closingDisabled={busy} onClose={onClose}>
    {cancel => <div className="form-stack">
      {accepted ? <p role="status">{message}</p> :
        <p>{copy('Кімната, витрати й розрахунки зникнуть для всіх. Відновити їх неможливо. Ліміт створення оновиться у звичайний час.', 'The room, expenses and balances will be permanently deleted for everyone. Your creation limit will reset at the usual time.')}</p>}
      {error && <p role="alert" className="field-error">{error}</p>}
      <div className="confirm-actions">
        <button className="button soft" type="button" onClick={cancel} disabled={busy}>
          {accepted ? copy('Готово', 'Done') : copy('Скасувати', 'Cancel')}
        </button>
        {step !== 'gone' && <button className={confirming ? 'button danger-action' : 'button soft'} type="button"
          onClick={() => void handleSubmit()} disabled={busy} aria-busy={busy || undefined}>
          {confirming ? copy('Видалити кімнату', 'Delete room') : copy('Перевірити стан', 'Check status')}
        </button>}
      </div>
    </div>}
  </Sheet>
}
