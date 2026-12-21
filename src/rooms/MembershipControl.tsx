import { readCalculation } from '../expenses/api/calculations'
import { readRoomDetails } from './api/room-overview'
import { useEffect, useRef, useState } from 'react'
import { ApiError, isAmbiguousWrite, sameRoomViewer } from '../transport/api'
import type { Calculation, Membership, RoomDetails } from '../transport/api'
import { money } from '../localization/room-currency'
import { clearMembershipAttempt } from '../expenses/expense-attempt'
import { guestSession, personalFinanceKey, queryClient, roomKey } from '../identity/guest-session'
import { useApiCopy, useCopy, useLanguage } from '../localization/language'
import { Icon } from '../shared/ui/Icon'
import { Sheet } from '../shared/ui/Sheet'
import { useMounted } from '../shared/hooks/use-mounted'
import { listRooms } from './api/room-lists'
import { changeMembership } from './api/change-membership'
import type { MemberAction } from './api/change-membership'
import { removeProfile } from './api/free-profiles'
import { refreshMembershipLists } from './memberships'

const actionCopy = {
  leave: {
    uk: { label: 'Вийти', title: 'Вийти з кімнати?', description: 'Історія й твої фінансові зобов’язання збережуться. Свої розрахунки можна переглянути окремо.' },
    en: { label: 'Leave', title: 'Leave room?', description: 'History and financial obligations will remain. You can still view your balances.' },
  },
  kick: {
    uk: { label: 'Видалити учасника', title: 'Видалити учасника?', description: 'Участь припиниться. Фінансова історія та зобов’язання збережуться. Для повернення потрібен дозвіл.' },
    en: { label: 'Remove participant', title: 'Remove participant?', description: 'Their participation will end. Financial history and obligations will remain. They need permission to return.' },
  },
  grant: {
    uk: { label: 'Дозволити повернення', title: 'Дозволити повернення?', description: 'Учасник зможе підтвердити повернення у свій профіль за звичайним запрошенням.' },
    en: { label: 'Allow return', title: 'Allow return?', description: 'The participant can confirm their return to their profile using a regular invitation.' },
  },
  revoke: {
    uk: { label: 'Відкликати дозвіл', title: 'Відкликати дозвіл?', description: 'Поточний дозвіл скасується. Активний учасник зможе дозволити повернення знову.' },
    en: { label: 'Revoke permission', title: 'Revoke permission?', description: 'Current permission will be revoked. An active participant can allow them to return again.' },
  },
  'remove-profile': {
    uk: { label: 'Видалити вільний профіль', title: 'Видалити вільний профіль?', description: 'Цей профіль зникне зі списку людей і запрошення.' },
    en: { label: 'Delete available profile', title: 'Delete available profile?', description: 'This profile will be removed from the participant list and invitation.' },
  },
} as const
const actionIcons = { leave: 'leave', kick: 'trash', grant: 'addPerson', revoke: 'close', 'remove-profile': 'trash' } as const

type Subject = {
  action: MemberAction | 'remove-profile'
  subjectId: string
  subjectVersion: number
  name: string
}

type Confirmation = { room: Membership } & ({ action: 'leave' } | Subject)

function writeMembershipChange(guest: string, selected: Confirmation) {
  const { id: roomId, membershipVersion: actorVersion, rosterVersion } = selected.room
  if (actorVersion === undefined || rosterVersion === undefined) throw new ApiError(409, 'membership_changed')
  const target = { roomId, actorVersion, rosterVersion }
  return guestSession.scoped(guest, actor => {
    const { action } = selected
    if (action === 'leave') return changeMembership(actor, { action, ...target, actorId: selected.room.participantId })
    const { subjectId, subjectVersion } = selected
    if (action === 'remove-profile') return removeProfile(actor, { ...target, participantId: subjectId })
    return changeMembership(actor, { action, ...target, subjectId, subjectVersion })
  })
}

function rosterConfirmsChange({ action, subjectId }: Subject, { participants }: RoomDetails) {
  const profile = participants.find(person => person.id === subjectId)
  switch (action) {
    case 'remove-profile': return !profile
    case 'kick': return profile?.membershipState === 'kicked'
    case 'grant': return profile?.returnGranted === true
    case 'revoke': return profile?.returnGranted === false
  }
}

async function readLeaveFinance(guest: string, room: Membership, signal: AbortSignal) {
  const finance = await guestSession.scoped(guest, (actor) =>
    readCalculation({ guest: actor, room: room.id, signal, viewer: room.participantId,
      cached: queryClient.getQueryData<Calculation>(personalFinanceKey(actor, room.id)) }), signal)
  return { pending: finance.pendingInvolvement,
    outgoing: finance.pairs.reduce((total, pair) => total + pair.outgoing, 0),
    incoming: finance.pairs.reduce((total, pair) => total + pair.incoming, 0) }
}

export function MembershipControl({ guest, room, finished, subject, beginLeave }: {
  guest: string; room: Membership; finished?: (action: Confirmation['action'], unfinished?: boolean) => void
  subject?: Subject
  beginLeave?: () => (unfinished?: boolean) => void
}) {
  const copy = useCopy()
  const language = useLanguage()
  const { apiMessage } = useApiCopy()
  const canLeave = room.membershipVersion !== undefined && !room.isOrganizer
  const action = subject?.action ?? (canLeave ? 'leave' : null)
  const [snapshot, setSnapshot] = useState<Confirmation>()
  const [busy, setBusy] = useState(false)
  const [step, setStep] = useState<'confirm' | 'check'>('confirm')
  const [error, setError] = useState('')
  const [leaveFinance, setLeaveFinance] = useState<Awaited<ReturnType<typeof readLeaveFinance>> | null>()
  const [leaveRetry, setLeaveRetry] = useState(0)
  const locked = useRef(false)
  const mounted = useMounted()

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

  // Only a confirmed leave returns a navigation decision. All other checks stay in the current view.
  async function checkOutcome(selected: Confirmation): Promise<boolean | undefined> {
    if (selected.action === 'leave') {
      const signal = AbortSignal.timeout(8_000)
      const { rooms } = await guestSession.scoped(guest, actor => listRooms(actor, signal), signal)
      if (!rooms.some(({ id }) => id === selected.room.id)) return finishLeave(selected.room)
    } else {
      const live = await guestSession.scoped(guest, actor => readRoomDetails({ guest: actor, roomId: selected.room.id }))
      if (rosterConfirmsChange(selected, live)) {
        finish(selected.action)
        return
      }
    }
    setError(copy('Зміну не вдалося підтвердити. Закрий це вікно й перевір актуальний стан перед новою дією.', 'Could not confirm the change. Close this dialog and check the current state before acting again.'))
  }

  function finish(currentAction: Confirmation['action'], unfinished?: boolean) {
    setSnapshot(undefined)
    refreshMembershipLists(guest)
    if (mounted.current) finished?.(currentAction, unfinished)
  }

  const checking = step === 'check'
  const needsFinance = snapshot?.action === 'leave' && !leaveFinance && !checking

  async function submit() {
    if (!snapshot || locked.current || needsFinance) return
    const leaving = snapshot.action === 'leave'
    const endLeave = leaving ? beginLeave?.() : undefined
    let unfinished: boolean | undefined
    locked.current = true
    setBusy(true)
    setError('')
    try {
      if (checking) {
        unfinished = await checkOutcome(snapshot)
        return
      }
      await writeMembershipChange(guest, snapshot)
      if (leaving) unfinished = await finishLeave(snapshot.room)
      else finish(snapshot.action)
    } catch (failure) {
      if (isAmbiguousWrite(failure)) {
        setStep('check')
        setError(copy('Не вдалося підтвердити результат запиту. Перевір стан перед наступною дією.', 'Could not confirm the result. Check the current status before your next action.'))
        // Revocation may already have removed this dialog. Verify a lost leave receipt with reads only.
        if (leaving && !checking) unfinished = await checkOutcome(snapshot).catch(() => undefined)
      } else {
        setError(apiMessage(failure))
        if (failure instanceof ApiError && [404, 409].includes(failure.status)) setStep('check')
      }
    } finally {
      endLeave?.(unfinished)
      locked.current = false
      setBusy(false)
    }
  }

  function retryFinance() {
    setLeaveFinance(undefined)
    setLeaveRetry(retry => retry + 1)
  }

  function open() {
    setSnapshot(subject ? { room, ...subject } : { room, action: 'leave' })
    setLeaveFinance(undefined)
    setStep('confirm')
    setError('')
  }

  const triggerLabel = action && actionCopy[action][language].label
  const current = snapshot?.action
  const dialog = current && actionCopy[current][language]
  const confirmLabel = current === 'grant' || current === 'revoke' ? copy('Підтвердити', 'Confirm') : dialog?.label

  return <>
    {action && triggerLabel && <button className={`icon-button lifecycle-trigger lifecycle-${action}`} type="button" aria-haspopup="dialog"
      aria-label={triggerLabel} title={triggerLabel} onClick={open}>
      <Icon name={actionIcons[action]} size={18} />
    </button>}
    {snapshot && dialog && <Sheet title={dialog.title} closingDisabled={busy} onClose={() => setSnapshot(undefined)}>
      {cancel => <div className="form-stack">
        {snapshot.action !== 'leave' && <strong><bdi>{snapshot.name}</bdi></strong>}
        <p>{dialog.description}</p>
        {current === 'leave' && leaveFinance === undefined && <p role="status">{copy('Перевіряємо твої розрахунки…', 'Checking your balances…')}</p>}
        {current === 'leave' && leaveFinance === null && <>
          <p role="alert">{copy('Не вдалося перевірити твої розрахунки.', 'Could not check your balances.')}</p>
          <button type="button" className="button soft" onClick={retryFinance}>{copy('Спробувати ще раз', 'Try again')}</button>
        </>}
        {current === 'leave' && leaveFinance && <ul className="list">
          {leaveFinance.pending && <li>{copy('Є витрати з твоєю участю, які ще не порахували.', 'You’re included in expenses that haven’t been settled yet.')}</li>}
          {leaveFinance.outgoing > 0 && <li>{copy('Мені переказати ·', 'I owe ·')} {money(leaveFinance.outgoing, room.currency)}</li>}
          {leaveFinance.incoming > 0 && <li>{copy('Мені мають переказати ·', 'Owed to me ·')} {money(leaveFinance.incoming, room.currency)}</li>}
        </ul>}
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="confirm-actions">
          <button type="button" className="button soft" onClick={cancel} disabled={busy}>{copy('Скасувати', 'Cancel')}</button>
          <button type="button" className={`button ${checking ? 'soft' : 'danger-action'}`} onClick={() => void submit()}
            disabled={busy || needsFinance} aria-busy={busy || undefined}>
            {checking ? copy('Перевірити стан', 'Check status') : confirmLabel}
          </button>
        </div>
      </div>}
    </Sheet>}
  </>
}
