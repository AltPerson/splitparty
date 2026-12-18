import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { retainedRoomProfileLimit } from '../../domain/room-capacity'
import { newParticipantName, participantName } from '../../domain/room-names'
import { api, ApiError, isAmbiguousWrite } from '../api'
import type { Membership, RoomDetails } from '../api'
import { guestSession } from '../guest-session'
import { useApiCopy, useCopy, useLanguage } from '../language'
import { ParticipantNameField } from '../participant-name-field'
import { Icon, Sheet } from '../ui'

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

export function RenameFreeProfile({ guest, room, subject, refresh }: {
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
