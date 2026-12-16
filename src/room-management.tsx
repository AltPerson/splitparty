import { clearAttempt, clearMembershipAttempt } from './expense-attempt'
import { retainedRoomProfileLimit } from '../domain/room-capacity'
import { useApiCopy, useCopy, useLanguage } from './language'
import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { newParticipantName, participantName } from '../domain/room-names'
import { api, ApiError, isAmbiguousWrite, localizedInvitationUrl, sameRoomViewer } from './api'
import type { Calculation, Membership, MembershipCommand, RoomDetails } from './api'
import { allowanceKey, formerRoomsKey, guestSession, personalFinanceKey, queryClient, roomKey, roomsKey } from './guest-session'
import { Participants } from './participants'
import { ParticipantNameField } from './participant-name-field'
import { CopyButton } from './copy-button'
import { ShareQr } from './share-qr'
import { Icon, Sheet } from './ui'
import { money } from './demo'

type Refresh = () => Promise<RoomDetails>
type Check = (details: RoomDetails) => string
export type RoomAction = 'write' | 'check'

export function uncertainParticipantAddition(details: RoomDetails, normalizedName: string, language: 'uk' | 'en' = 'uk') {
  if (details.participants.some(({ displayName }) => participantName(displayName)?.normalized === normalizedName)) {
    return language === 'en' ? 'A profile with that name is already in the list. We could not confirm who added it.' :
      'Профіль із таким ім’ям уже є в списку. Хто його додав, підтвердити не вдалося.'
  }
  if (language === 'en') return details.room.closedAt === null ? 'There is no profile with that name. You can try again.' : 'The room is closed.'
  return details.room.closedAt === null ? 'Профілю з таким ім’ям немає в списку. Можеш спробувати ще раз.' : 'Кімнату закрито.'
}

function useRoomOperation(refresh: Refresh, onBusy: (action?: RoomAction) => void) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const lock = useRef(false)
  const [pending, setPending] = useState<RoomAction>()
  const busy = Boolean(pending)
  const [check, setCheck] = useState<Check>()
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [writeConfirmed, setWriteConfirmed] = useState(false)

  async function reconcile(check: Check) {
    setCheck(() => check)
    try {
      setMessage(check(await refresh()))
      setCheck(undefined)
      setError('')
      setWriteConfirmed(false)
      return true
    } catch (error) {
      setError(copy("Не вдалося перевірити стан кімнати. ", "Could not check the room status. ") + apiMessage(error))
      return false
    }
  }

  async function attempt(kind: RoomAction, action: () => Promise<unknown>) {
    if (lock.current) return
    lock.current = true
    setPending(kind)
    onBusy(kind)
    try { await action() }
    finally { lock.current = false; setPending(undefined); onBusy() }
  }

  function submit(write: () => Promise<void>, uncertain: Check, onConfirmed?: () => void) {
    if (check) return
    void attempt('write', async () => {
      setMessage('')
      setError('')
      try { await write() }
      catch (error) {
        if (isAmbiguousWrite(error)) await reconcile(uncertain)
        else setError(apiMessage(error))
        return
      }
      if (!await reconcile(() => {
        onConfirmed?.()
        return ''
      })) setWriteConfirmed(true)
    })
  }

  return {
    busy, writing: pending === 'write', blocked: busy || Boolean(check), submit, setError,
    feedback: <>
      <div role="status" className="local-action-feedback">{message && <p>{message}</p>}</div>
      {error && <p role="alert" className="field-error">
        {writeConfirmed ? copy("Зміну збережено. Перед наступною дією перевір актуальний стан кімнати.", "Change saved. Check the current room before taking another action.") : error}
      </p>}
      {check && pending !== 'write' && <button className="button soft" type="button" disabled={busy} aria-busy={busy || undefined}
        onClick={() => void attempt('check', () => reconcile(check))}>
        {copy("Перевірити стан кімнати", "Check room status")}
      </button>}
    </>,
  }
}

export function RoomPeople({ data, guest, refresh, finalized }: { data: RoomDetails; guest: string; refresh: Refresh; finalized: boolean }) {
  const { room, participants } = data
  return <Participants highlightViewer viewer={room.participantId} roster={participants.map(({ id, displayName, claimed, membershipState }) => ({
    id, name: displayName, claimed,
    role: id === room.participantId && room.isOrganizer ? 'Організатор' : membershipState === 'left' ? 'Вийшов із кімнати' :
      membershipState === 'kicked' ? 'Видалено з кімнати' : claimed ? 'У кімнаті' : 'Вільний профіль',
  }))} actions={room.closedAt === null ? (person) => {
    const subject = participants.find(({ id }) => id === person.id)
    if (!subject || subject.id === room.participantId || subject.membershipVersion === undefined ||
      room.membershipVersion === undefined || room.rosterVersion === undefined) return null
    if (!subject.claimed) return <div className="profile-actions">
      {finalized && <ProfileInvitationButton guest={guest} room={room.id} subject={subject} />}
      <RenameFreeProfile guest={guest} room={room} subject={subject} refresh={refresh} />
      {subject.canRemove && <LifecycleControl guest={guest} room={room} finished={() => void refresh().catch(() => undefined)}
        subject={{ action: 'remove-profile', subjectId: subject.id, subjectVersion: subject.membershipVersion, name: subject.displayName }} />}
    </div>
    const action = subject.membershipState === 'kicked'
      ? subject.returnGranted ? subject.canRevokeReturn ? 'revoke' : null : 'grant'
      : room.isOrganizer && subject.membershipState === 'active' ? 'kick' : null
    if (!action) return null
    return <LifecycleControl guest={guest} room={room} finished={() => void refresh().catch(() => undefined)}
      subject={{ action, subjectId: subject.id, subjectVersion: subject.membershipVersion, name: subject.displayName }} />
  } : undefined} />
}

function ProfileInvitationButton({ guest, room, subject }: {
  guest: string; room: string; subject: { id: string; displayName: string }
}) {
  const copy = useCopy()
  const language = useLanguage()
  const { apiMessage } = useApiCopy()
  const [open, setOpen] = useState(false)
  const [invitationUrl, setInvitationUrl] = useState<string>()
  const url = invitationUrl && localizedInvitationUrl(invitationUrl, language)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)

  async function issue() {
    if (submitting.current) return
    submitting.current = true
    setBusy(true)
    setError('')
    try {
      const { invitationUrl } = await guestSession.scoped(guest, (actor) => api.issueProfileInvitation(actor, room, subject.id))
      setInvitationUrl(invitationUrl)
    } catch (failure) {
      setError(apiMessage(failure))
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  return <>
    <button className="icon-button profile-rename" type="button"
      aria-label={copy(`Запросити · ${subject.displayName}`, `Invite · ${subject.displayName}`)}
      title={copy(`Запросити · ${subject.displayName}`, `Invite · ${subject.displayName}`)}
      aria-haspopup="dialog" onClick={() => setOpen(true)}><Icon name="link" size={18} /></button>
    {open && <Sheet title={copy("Одноразове запрошення", "One-time invitation")} variant="compact" closingDisabled={busy}
      onClose={() => { setOpen(false); setInvitationUrl(undefined); setError('') }}>
      {() => <div className="form-stack">
        <strong><bdi>{subject.displayName}</bdi></strong>
        <p className="muted">{copy("Запрошення діє до першого вступу.", "This invitation can only be used once.")}</p>
        {url ? <>
          <ShareQr url={url} />
          <div className="invite-preview"><Icon name="link" /><code>{url}</code></div>
          <CopyButton value={url} label={copy("Скопіювати посилання", "Copy link")} target="посилання" guest={guest} primary />
        </> : <>
          <p className="muted">{copy("Нове посилання замінює попереднє для цього профілю.", "A new link replaces the previous link for this profile.")}</p>
          <button type="button" className="button primary" disabled={busy} aria-busy={busy || undefined} onClick={() => void issue()}>
            {copy("Створити посилання", "Create link")}
          </button>
        </>}
        {error && <p className="field-error" role="alert">{error}</p>}
      </div>}
    </Sheet>}
  </>
}

function RenameFreeProfile({ guest, room, subject, refresh }: {
  guest: string; room: Membership; subject: { id: string; displayName: string }; refresh: Refresh
}) {
  const copy = useCopy()
  const [draft, setDraft] = useState<{ value: string; actorVersion: number; rosterVersion: number }>()
  const operation = useRoomOperation(refresh, () => undefined)
  const { membershipVersion, rosterVersion } = room
  return <>
    <button className="icon-button profile-rename" type="button" aria-label={copy("Перейменувати вільний профіль", "Rename available profile")}
      title={copy("Перейменувати вільний профіль", "Rename available profile")} aria-haspopup="dialog" onClick={() => {
        if (membershipVersion !== undefined && rosterVersion !== undefined) {
          operation.setError('')
          setDraft({ value: subject.displayName, actorVersion: membershipVersion, rosterVersion })
        }
      }}><Icon name="edit" size={18} /></button>
    {draft && <Sheet title={copy("Перейменувати вільний профіль", "Rename available profile")} variant="compact" closingDisabled={operation.busy} onClose={() => setDraft(undefined)}>
      {(close) => <form className="form-stack" onSubmit={(event) => {
        event.preventDefault()
        if (draft.value === subject.displayName) { close(); return }
        const name = newParticipantName(draft.value)
        if (!name) { operation.setError(copy("Введи ім’я до 80 символів.", "Enter a name of up to 80 characters.")); return }
        if (name.display === subject.displayName) { close(); return }
        operation.submit(async () => {
          await guestSession.scoped(guest, (actor) => api.renameProfile(actor, room.id, subject.id,
            draft.actorVersion, draft.rosterVersion, name.display))
        }, (details) => details.participants.find(({ id }) => id === subject.id)?.displayName === name.display
          ? copy("Нове ім’я вже відображається у списку.", "The new name is already in the list.") : copy("Зміну не підтверджено. Закрий вікно й перевір актуальний профіль.", "The change couldn’t be confirmed. Close this dialog and check the profile."), close)
      }}>
        <ParticipantNameField value={draft.value} maxLength={80} readOnly={operation.busy}
          onChange={(event) => setDraft({ ...draft, value: event.target.value })} />
        <button className="button primary" type="submit" disabled={operation.blocked} aria-busy={operation.writing || undefined}>{copy("Зберегти", "Save")}</button>
        {operation.feedback}
      </form>}
    </Sheet>}
  </>
}

export function AddRoomPerson({ guest, data, refresh, onBusy, available }: {
  available: boolean
  guest: string; data: RoomDetails; refresh: Refresh; onBusy: (action?: RoomAction) => void
}) {
  const language = useLanguage()
  const copy = useCopy()
  const { room } = data
  const [name, setName] = useState('')
  const [expanded, setExpanded] = useState(false)
  const [added, setAdded] = useState(false)
  const cooldown = useRef<number | undefined>(undefined)
  const operation = useRoomOperation(refresh, onBusy)
  const open = room.closedAt === null
  const hasSpace = data.participants.length < retainedRoomProfileLimit

  useEffect(() => () => window.clearTimeout(cooldown.current), [])

  function confirmAddition() {
    setAdded(true)
    cooldown.current = window.setTimeout(() => {
      cooldown.current = undefined
      setAdded(false)
    }, 1000)
  }

  function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!available || !open || !hasSpace || operation.blocked || cooldown.current !== undefined) return
    const profile = newParticipantName(name)
    if (!profile) { operation.setError(copy("Введи ім’я до 80 символів.", "Enter a name of up to 80 characters.")); return }
    operation.submit(async () => {
      try {
        await guestSession.scoped(guest, (actor) => api.addParticipant(actor, room.id, profile.display, room.membershipVersion))
      } catch (error) {
        if (error instanceof ApiError && ['roster_full', 'profile_creation_finalized'].includes(error.code)) await Promise.allSettled([refresh()])
        throw error
      }
      setName('')
    }, (latest) => uncertainParticipantAddition(latest, profile.normalized, language), confirmAddition)
  }

  if (!expanded) return hasSpace ? <button type="button" className="button room-add-person-action"
    disabled={!available} aria-expanded={false} onClick={() => setExpanded(true)}>
    <Icon name="addPerson" size={18} /> {copy("Додати людину", "Add a person")}
  </button> : null

  return <form className="form-stack" onSubmit={add}>
    {open && hasSpace ? <>
      <ParticipantNameField autoFocus value={name} onChange={(event) => setName(event.target.value)}
        maxLength={80} readOnly={operation.busy} required />
      <button className="button primary" type="submit" disabled={!available || operation.blocked}
        aria-busy={operation.writing || undefined} aria-disabled={added || undefined} data-action-confirmed={added || undefined}>
        {added ? <><Icon name="check" size={16} /> {copy("Додано", "Added")}</> : copy("Додати", "Add")}
      </button>
    </> : <p role="status">{open ? copy("Усі місця для профілів зайняті.", "All profile slots are full.") : copy("Кімнату закрито.", "The room is closed.")}</p>}
    <span role="status" className="sr-only">{added ? copy("Людину додано.", "Person added.") : ''}</span>
    {operation.feedback}
  </form>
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

export function LifecycleControl({ guest, room, finished, subject, beginLeave }: {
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
          if (currentAction === 'remove-profile') await api.removeProfile(actor, room.id, subjectId, actorVersion, rosterVersion)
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
