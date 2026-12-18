import { useEffect, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { retainedRoomProfileLimit } from '../../domain/room-capacity'
import { newParticipantName, participantName } from '../../domain/room-names'
import { ApiError, isAmbiguousWrite } from '../api'
import type { Membership, RoomDetails } from '../api'
import { guestSession } from '../guest-session'
import { useApiCopy, useCopy, useLanguage } from '../language'
import { ParticipantNameField } from '../participant-name-field'
import { Icon, Sheet } from '../ui'
import { addParticipant, renameProfile } from './api/free-profiles'

type Refresh = () => Promise<RoomDetails>
type ProfileWrite = {
  write: () => Promise<void>
  describeUncertain: (details: RoomDetails) => string
  onConfirmed: () => void
}
type RosterCheck =
  | { outcome: 'confirmed'; onConfirmed: () => void }
  | { outcome: 'uncertain'; describe: (details: RoomDetails) => string }
export type RoomAction = 'write' | 'check'

export function uncertainParticipantAddition(details: RoomDetails, normalizedName: string, language: 'uk' | 'en' = 'uk') {
  if (details.participants.some(({ displayName }) => participantName(displayName)?.normalized === normalizedName)) {
    return language === 'en' ? 'A profile with that name is already in the list. We could not confirm who added it.' :
      'Профіль із таким ім’ям уже є в списку. Хто його додав, підтвердити не вдалося.'
  }
  if (language === 'en') return details.room.closedAt === null ? 'There is no profile with that name. You can try again.' : 'The room is closed.'
  return details.room.closedAt === null ? 'Профілю з таким ім’ям немає в списку. Можеш спробувати ще раз.' : 'Кімнату закрито.'
}

function useProfileWrite(refresh: Refresh, onBusy?: (action?: RoomAction) => void) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const lock = useRef(false)
  const [pending, setPending] = useState<RoomAction>()
  const busy = Boolean(pending)
  const [check, setCheck] = useState<RosterCheck>()
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')

  function validateName(value: string) {
    const name = newParticipantName(value)
    if (!name) setError(copy("Введи ім’я до 80 символів.", "Enter a name of up to 80 characters."))
    return name
  }

  async function reconcile(result: RosterCheck) {
    // A retry retains the outcome and repeats only the roster read.
    setCheck(result)
    try {
      const latest = await refresh()
      if (result.outcome === 'confirmed') {
        result.onConfirmed()
      } else {
        setMessage(result.describe(latest))
      }
      setCheck(undefined)
      setError('')
    } catch (failure) {
      setError(copy("Не вдалося перевірити стан кімнати. ", "Could not check the room status. ") + apiMessage(failure))
    }
  }

  async function attempt(kind: RoomAction, action: () => Promise<void>) {
    if (lock.current) return
    lock.current = true
    setPending(kind)
    onBusy?.(kind)
    try {
      await action()
    } finally {
      lock.current = false
      setPending(undefined)
      onBusy?.()
    }
  }

  function submit({ write, describeUncertain, onConfirmed }: ProfileWrite) {
    if (check) return
    void attempt('write', async () => {
      setMessage('')
      setError('')
      try {
        await write()
      } catch (failure) {
        if (isAmbiguousWrite(failure)) await reconcile({ outcome: 'uncertain', describe: describeUncertain })
        else setError(apiMessage(failure))
        return
      }
      await reconcile({ outcome: 'confirmed', onConfirmed })
    })
  }

  const alert = error && check?.outcome === 'confirmed'
    ? copy("Зміну збережено. Перед наступною дією перевір актуальний стан кімнати.", "Change saved. Check the current room before taking another action.")
    : error
  return {
    busy, writing: pending === 'write', blocked: busy || Boolean(check), submit, validateName, setError,
    feedback: <>
      <div role="status" className="local-action-feedback">{message && <p>{message}</p>}</div>
      {alert && <p role="alert" className="field-error">{alert}</p>}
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
  const operation = useProfileWrite(refresh)
  const label = copy("Перейменувати вільний профіль", "Rename available profile")

  function open() {
    const { membershipVersion, rosterVersion } = room
    if (membershipVersion === undefined || rosterVersion === undefined) return
    operation.setError('')
    setDraft({ value: subject.displayName, actorVersion: membershipVersion, rosterVersion })
  }

  function save(event: FormEvent<HTMLFormElement>, close: () => void) {
    event.preventDefault()
    if (!draft) return
    if (draft.value === subject.displayName) return close()
    const name = operation.validateName(draft.value)
    if (!name) return
    if (name.display === subject.displayName) return close()

    const { actorVersion, rosterVersion } = draft
    operation.submit({
      async write() {
        await guestSession.scoped(guest, actor => renameProfile(actor, {
          roomId: room.id, participantId: subject.id, actorVersion, rosterVersion, displayName: name.display,
        }))
      },
      describeUncertain(details) {
        const current = details.participants.find(person => person.id === subject.id)
        return current?.displayName === name.display
          ? copy("Нове ім’я вже відображається у списку.", "The new name is already in the list.")
          : copy("Зміну не підтверджено. Закрий вікно й перевір актуальний профіль.", "The change couldn’t be confirmed. Close this dialog and check the profile.")
      },
      onConfirmed: close,
    })
  }

  return <>
    <button className="icon-button profile-rename" type="button" aria-label={label}
      title={label} aria-haspopup="dialog" onClick={open}><Icon name="edit" size={18} /></button>
    {draft && <Sheet title={label} variant="compact" closingDisabled={operation.busy} onClose={() => setDraft(undefined)}>
      {close => <form className="form-stack" onSubmit={event => save(event, close)}>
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
  const operation = useProfileWrite(refresh, onBusy)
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
    const profile = operation.validateName(name)
    if (!profile) return
    operation.submit({
      async write() {
        try {
          await guestSession.scoped(guest, actor => addParticipant(actor, {
            roomId: room.id, displayName: profile.display, membershipVersion: room.membershipVersion,
          }))
        } catch (error) {
          if (error instanceof ApiError && ['roster_full', 'profile_creation_finalized'].includes(error.code)) {
            await Promise.allSettled([refresh()])
          }
          throw error
        }
        setName('')
      },
      describeUncertain: latest => uncertainParticipantAddition(latest, profile.normalized, language),
      onConfirmed: confirmAddition,
    })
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
