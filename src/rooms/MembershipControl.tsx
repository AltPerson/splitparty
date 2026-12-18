import { useEffect, useRef, useState } from 'react'
import { api, ApiError, isAmbiguousWrite, sameRoomViewer } from '../api'
import type { Calculation, Membership, MembershipCommand, RoomDetails } from '../api'
import { money } from '../demo'
import { clearMembershipAttempt } from '../expense-attempt'
import { formerRoomsKey, guestSession, personalFinanceKey, queryClient, roomKey, roomsKey } from '../guest-session'
import { useApiCopy, useCopy } from '../language'
import { Icon, Sheet } from '../ui'
import { removeProfile } from './api/free-profiles'

const actionCopy = {
  leave: [['Вийти', 'Вийти з кімнати?', 'Історія й твої фінансові зобов’язання збережуться. Свої розрахунки можна переглянути окремо.'], ["Leave","Leave room?","History and financial obligations will remain. You can still view your balances."]],
  kick: [['Видалити учасника', 'Видалити учасника?', 'Участь припиниться. Фінансова історія та зобов’язання збережуться. Для повернення потрібен дозвіл.'], ["Remove participant","Remove participant?","Their participation will end. Financial history and obligations will remain. They need permission to return."]],
  grant: [['Дозволити повернення', 'Дозволити повернення?', 'Учасник зможе підтвердити повернення у свій профіль за звичайним запрошенням.'], ["Allow return","Allow return?","The participant can confirm their return to their profile using a regular invitation."]],
  revoke: [['Відкликати дозвіл', 'Відкликати дозвіл?', 'Поточний дозвіл скасується. Активний учасник зможе дозволити повернення знову.'], ["Revoke permission","Revoke permission?","Current permission will be revoked. An active participant can allow them to return again."]],
  'remove-profile': [['Видалити вільний профіль', 'Видалити вільний профіль?', 'Цей профіль зникне зі списку людей і запрошення.'], ["Delete available profile","Delete available profile?","This profile will be removed from the participant list and invitation."]],
} as const
const actionIcons = { leave: 'leave', kick: 'trash', grant: 'addPerson', revoke: 'close', 'remove-profile': 'trash' } as const

type Subject = Pick<Extract<MembershipCommand, { subjectId: string }>, 'subjectId' | 'subjectVersion'> & {
  action: Extract<MembershipCommand, { subjectId: string }>['action'] | 'remove-profile'; name: string
}

async function readLeaveFinance(guest: string, room: Membership, signal: AbortSignal) {
  const finance = await guestSession.scoped(guest, (actor) =>
    api.calculation(actor, room.id, signal, room.participantId,
      queryClient.getQueryData<Calculation>(personalFinanceKey(actor, room.id))), signal)
  return { pending: finance.pendingInvolvement,
    outgoing: finance.pairs.reduce((total, pair) => total + pair.outgoing, 0),
    incoming: finance.pairs.reduce((total, pair) => total + pair.incoming, 0) }
}

export function MembershipControl({ guest, room, finished, subject, beginLeave }: {
  guest: string; room: Membership; finished?: (action: keyof typeof actionCopy, unfinished?: boolean) => void
  subject?: Subject
  beginLeave?: () => (unfinished?: boolean) => void
}) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const action = subject?.action ?? (room.membershipVersion !== undefined && !room.isOrganizer ? 'leave' : null)
  const [snapshot, setSnapshot] = useState<{ room: Membership; action: keyof typeof actionCopy; subject?: Subject }>()
  const [busy, setBusy] = useState(false)
  const [unknown, setUnknown] = useState(false)
  const [error, setError] = useState('')
  const [leaveFinance, setLeaveFinance] = useState<Awaited<ReturnType<typeof readLeaveFinance>> | null>()
  const [leaveRetry, setLeaveRetry] = useState(0)
  const locked = useRef(false)
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    if (snapshot?.action !== 'leave') return
    const request = new AbortController()
    void readLeaveFinance(guest, snapshot.room, AbortSignal.any([request.signal, AbortSignal.timeout(8_000)])).then(
      (finance) => { if (!request.signal.aborted) setLeaveFinance(finance) },
      () => { if (!request.signal.aborted) setLeaveFinance(null) })
    return () => request.abort()
  }, [guest, room.id, snapshot, leaveRetry])

  async function finishLeave(departing: Membership) {
    const finance = await readLeaveFinance(guest, departing, AbortSignal.timeout(8_000)).catch(() => undefined)
    // A return can reuse the room and participant while the leave receipt is in flight.
    clearMembershipAttempt(guest, departing)
    const queryKey = roomKey(guest, departing.id)
    const cached = queryClient.getQueryData<RoomDetails>(queryKey)
    if (cached && sameRoomViewer(departing, cached.room)) {
      void queryClient.cancelQueries({ queryKey })
      queryClient.removeQueries({ queryKey })
    }
    // The write succeeded. Open the scoped dialog with its read-only retry if the outcome could not be loaded.
    const unfinished = !finance || Boolean(finance.pending || finance.outgoing || finance.incoming)
    finish('leave', unfinished)
    return unfinished
  }

  async function reconcile(selected: NonNullable<typeof snapshot>, currentAction: keyof typeof actionCopy) {
    if (currentAction === 'leave') {
      const signal = AbortSignal.timeout(8_000)
      const { rooms } = await guestSession.scoped(guest, actor => api.rooms(actor, signal), signal)
      if (!rooms.some(({ id }) => id === selected.room.id)) return finishLeave(selected.room)
    } else {
      const live = await guestSession.scoped(guest, (actor) => api.room(actor, room.id))
      const profile = live.participants.find(({ id }) => id === selected.subject?.subjectId)
      const observed = currentAction === 'remove-profile' ? !profile :
        currentAction === 'kick' ? profile?.membershipState === 'kicked' :
          currentAction === 'grant' ? profile?.returnGranted === true : profile?.returnGranted === false
      if (observed) { finish(currentAction); return }
    }
    setError(copy("Зміну не вдалося підтвердити. Закрий це вікно й перевір актуальний стан перед новою дією.", "Could not confirm the change. Close this dialog and check the current state before acting again."))
  }

  function finish(currentAction: keyof typeof actionCopy, unfinished?: boolean) {
    setSnapshot(undefined)
    void queryClient.invalidateQueries({ queryKey: roomsKey(guest) })
    void queryClient.invalidateQueries({ queryKey: formerRoomsKey(guest) })
    if (mounted.current) finished?.(currentAction, unfinished)
  }

  async function submit() {
    if (!snapshot || locked.current) return
    const selected = snapshot
    const currentAction = selected.action
    if (currentAction === 'leave' && !leaveFinance && !unknown) return
    const endLeave = currentAction === 'leave' ? beginLeave?.() : undefined
    let unfinished: boolean | void = undefined
    locked.current = true
    setBusy(true)
    setError('')
    try {
      if (unknown) { unfinished = await reconcile(selected, currentAction); return }
      const { membershipVersion: actorVersion, rosterVersion } = selected.room
      if (actorVersion === undefined || rosterVersion === undefined) throw new ApiError(409, 'membership_changed')
      await guestSession.scoped(guest, async (actor) => {
        if (currentAction === 'leave') await api.membershipAction(actor, selected.room.id, { action: 'leave', actorVersion, rosterVersion })
        else if (selected.subject) {
          const { subjectId, subjectVersion } = selected.subject
          if (currentAction === 'remove-profile') await removeProfile(actor, { roomId: room.id, participantId: subjectId, actorVersion, rosterVersion })
          else await api.membershipAction(actor, room.id, { action: currentAction, actorVersion, rosterVersion, subjectId, subjectVersion })
        }
      })
      if (currentAction === 'leave') unfinished = await finishLeave(selected.room)
      else finish(currentAction)
    } catch (failure) {
      if (isAmbiguousWrite(failure)) {
        setUnknown(true)
        setError(copy("Не вдалося підтвердити результат запиту. Перевір стан перед наступною дією.", "Could not confirm the result. Check the current status before your next action."))
        // Revocation may already have removed this dialog. Verify a lost leave receipt with reads only.
        if (currentAction === 'leave' && !unknown) unfinished = await reconcile(selected, currentAction).catch(() => undefined)
      } else {
        setError(apiMessage(failure))
        if (failure instanceof ApiError && [404, 409].includes(failure.status)) setUnknown(true)
      }
    } finally {
      endLeave?.(typeof unfinished === 'boolean' ? unfinished : undefined)
      locked.current = false
      setBusy(false)
    }
  }

  if (!action && !snapshot) return null
  const current = snapshot?.action
  const trigger = action && <button className={`icon-button lifecycle-trigger lifecycle-${action}`} type="button" aria-haspopup="dialog"
    aria-label={copy(actionCopy[action][0][0], actionCopy[action][1][0])} title={copy(actionCopy[action][0][0], actionCopy[action][1][0])} onClick={() => {
      setSnapshot({ room, action, subject }); setLeaveFinance(undefined); setUnknown(false); setError('')
    }}><Icon name={actionIcons[action]} size={18} /></button>
  return <>
    {trigger}
    {current && <Sheet title={copy(actionCopy[current][0][1], actionCopy[current][1][1])} closingDisabled={busy} onClose={() => setSnapshot(undefined)}>
      {(cancel) => <div className="form-stack">
        {snapshot.subject && <strong><bdi>{snapshot.subject.name}</bdi></strong>}
        <p>{copy(actionCopy[current][0][2], actionCopy[current][1][2])}</p>
        {current === 'leave' && leaveFinance === undefined && <p role="status">{copy("Перевіряємо твої розрахунки…", "Checking your balances…")}</p>}
        {current === 'leave' && leaveFinance === null && <>
          <p role="alert">{copy("Не вдалося перевірити твої розрахунки.", "Could not check your balances.")}</p>
          <button type="button" className="button soft" onClick={() => {
            setLeaveFinance(undefined); setLeaveRetry((retry) => retry + 1)
          }}>{copy("Спробувати ще раз", "Try again")}</button>
        </>}
        {current === 'leave' && leaveFinance && <ul className="list">
          {leaveFinance.pending && <li>{copy("Є витрати з твоєю участю, які ще не порахували.", "You’re included in expenses that haven’t been settled yet.")}</li>}
          {leaveFinance.outgoing > 0 && <li>{copy("Мені переказати ·", "I owe ·")} {money(leaveFinance.outgoing, room.currency)}</li>}
          {leaveFinance.incoming > 0 && <li>{copy("Мені мають переказати ·", "Owed to me ·")} {money(leaveFinance.incoming, room.currency)}</li>}
        </ul>}
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="confirm-actions">
          <button type="button" className="button soft" onClick={cancel} disabled={busy}>{copy("Скасувати", "Cancel")}</button>
          <button type="button" className={`button ${unknown ? 'soft' : 'danger-action'}`} onClick={() => void submit()}
            disabled={busy || current === 'leave' && !leaveFinance && !unknown} aria-busy={busy || undefined}>{unknown ? copy("Перевірити стан", "Check status") :
              current === 'grant' || current === 'revoke' ? copy("Підтвердити", "Confirm") : copy(actionCopy[current][0][0], actionCopy[current][1][0])}</button>
        </div>
      </div>}
    </Sheet>}
  </>
}
