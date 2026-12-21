import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ApiError, isAmbiguousWrite } from '../transport/api'
import type { Membership } from '../transport/api'
import type { ListedMembership } from './api/room-lists'
import { clearAttempt } from '../expenses/expense-attempt'
import { allowanceKey, formerRoomsKey, guestSession, queryClient, roomKey, roomsKey } from '../identity/guest-session'
import { useApiCopy, useCopy } from '../localization/language'
import { Icon } from '../shared/ui/Icon'
import { Sheet } from '../shared/ui/Sheet'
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

type Operation = 'posting' | 'checking' | 'unknown'

// Keep the receipt visible when accepting deletion replaces the room screen with the landing page.
export function RoomDeletion({ guest, children, onAccepted }: {
  guest: string | null; children: ReactNode; onAccepted: (roomId: string) => void
}) {
  // A prompt belongs to the verified session. An unresolved write belongs to its guest and room.
  const [target, setTarget] = useState<{ guest: string; roomId: string }>()
  const [operations, setOperations] = useState(() => new Map<string, Operation>())
  if (target && target.guest !== guest) setTarget(undefined)

  function open(roomId: string) {
    if (guest) setTarget({ guest, roomId })
  }

  const key = target && JSON.stringify([target.guest, target.roomId])

  function setOperation(operation: Operation | undefined) {
    if (!key) return
    setOperations(previous => {
      const next = new Map(previous)
      if (operation) next.set(key, operation)
      else next.delete(key)
      return next
    })
  }

  return <>
    <DeleteRoomContext.Provider value={open}>{children}</DeleteRoomContext.Provider>
    {target && key && <DeleteRoomDialog key={key} {...target} operation={operations.get(key)}
      setOperation={setOperation} onClose={() => setTarget(undefined)} onAccepted={onAccepted} />}
  </>
}

function DeleteRoomDialog({ guest, roomId, operation, setOperation, onClose, onAccepted }: {
  guest: string; roomId: string; operation?: Operation; setOperation: (operation: Operation | undefined) => void
  onClose: () => void; onAccepted: (roomId: string) => void
}) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const [receipt, setReceipt] = useState<'pending' | 'gone'>()
  const [error, setError] = useState('')
  const request = useRef<AbortController | null>(null)
  const busy = operation === 'posting' || operation === 'checking'
  const confirming = !receipt && (!operation || operation === 'posting')

  // Retire this dialog's feedback and session invalidation, without cancelling the HTTP write.
  useLayoutEffect(() => () => request.current?.abort(), [])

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
    if (request.current || busy || receipt === 'gone') return
    const controller = new AbortController()
    request.current = controller
    const sameGuest = guestSession.feedbackScope(guest)
    const isCurrent = () => sameGuest() && !controller.signal.aborted
    setOperation(confirming ? 'posting' : 'checking')
    setError('')
    let needsStatus = false
    try {
      const outcome = await guestSession.scoped(guest, resolveDeletion, controller.signal)
      if (!isCurrent()) return
      if (outcome === 'available') {
        setReceipt(undefined)
        setError(copy('Кімната ще доступна. Можеш підтвердити видалення ще раз.', 'The room is still available. You can confirm deletion again.'))
        return
      }

      setReceipt(outcome)
      if (!receipt) await acceptDeletion(isCurrent)
    } catch (failure) {
      if (!isCurrent()) return
      const missing = failure instanceof ApiError && failure.status === 404
      needsStatus = !confirming || missing || isAmbiguousWrite(failure)
      setError(apiMessage(failure))
    } finally {
      // A detached dialog cannot authorize a retry, even if the same guest has returned.
      setOperation(!isCurrent() || needsStatus ? 'unknown' : undefined)
      request.current = null
    }
  }

  const message = receipt === 'gone'
    ? copy('Дані кімнати повністю видалено.', 'Room data has been deleted.')
    : copy('Кімната вже недоступна. Видалення даних триває.', 'The room is unavailable. Data deletion is still in progress.')
  return <Sheet title={copy('Видалити кімнату?', 'Delete room?')} closingDisabled={busy} onClose={onClose}>
    {cancel => <div className="form-stack">
      {receipt ? <p role="status">{message}</p> :
        <p>{copy('Кімната, витрати й розрахунки зникнуть для всіх. Відновити їх неможливо. Ліміт створення оновиться у звичайний час.', 'The room, expenses and balances will be permanently deleted for everyone. Your creation limit will reset at the usual time.')}</p>}
      {error && <p role="alert" className="field-error">{error}</p>}
      <div className="confirm-actions">
        <button className="button soft" type="button" onClick={cancel} disabled={busy}>
          {receipt ? copy('Готово', 'Done') : copy('Скасувати', 'Cancel')}
        </button>
        {receipt !== 'gone' && <button className={confirming ? 'button danger-action' : 'button soft'} type="button"
          onClick={() => void handleSubmit()} disabled={busy} aria-busy={busy || undefined}>
          {confirming ? copy('Видалити кімнату', 'Delete room') : copy('Перевірити стан', 'Check status')}
        </button>}
      </div>
    </div>}
  </Sheet>
}
