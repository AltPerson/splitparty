import { Link, useLocation } from 'react-router'
import { useId, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { defaultRoomCurrency, isRoomCurrency, roomCurrencies } from '../../domain/room-currency'
import { newParticipantName } from '../../domain/room-names'
import welcome from '../assets/art/room-welcome.webp'
import { useCopy } from '../language'
import { ParticipantNameField } from '../participant-name-field'
import { Sheet } from '../ui'
import type { CreateRoomRequest } from './api/create-room'

type EntryError = string | { untilConfirmed: string; current: () => boolean }
type EntryResult = EntryError | void | Promise<EntryError | void>
type EntryFeedback = {
  blocked?: boolean
  confirmation?: ReactNode
  followUp?: ReactNode
  onClose?: () => void
}

function readParticipantName(data: FormData, copy: ReturnType<typeof useCopy>) {
  const participant = newParticipantName(String(data.get('name') ?? ''))
  if (!participant) return { error: copy('Введи ім’я до 80 символів.', 'Enter a name of up to 80 characters.') }
  return { displayName: participant.display }
}

export type CreateRoomInput = Required<CreateRoomRequest>

export function CreateRoomForm({ onCreate, parseRoomName, ...feedback }: EntryFeedback & {
  onCreate: (input: CreateRoomInput) => EntryResult
  parseRoomName: (value: string) => string | undefined
}) {
  const copy = useCopy()
  const currencyId = useId()

  function submit(data: FormData) {
    const participant = readParticipantName(data, copy)
    if (participant.error) return participant.error
    const name = parseRoomName(String(data.get('room') ?? ''))
    if (!name) return copy('Введи назву кімнати до 80 символів.', 'Enter a room name of up to 80 characters.')
    const currency = data.get('currency')
    if (!isRoomCurrency(currency)) return copy('Обери валюту кімнати.', 'Choose a room currency.')
    return onCreate({ name, displayName: participant.displayName, currency })
  }

  return <EntryForm {...feedback} title={copy('Створити кімнату', 'Create a room')} submit={submit}>
    {busy => <>
      <label className="field">
        {copy('Назва кімнати', 'Room name')}
        <input name="room" placeholder={copy('Наприклад, вихідні з друзями', 'For example, a weekend with friends')}
          maxLength={80} readOnly={busy} required />
      </label>
      <div className="field">
        <label htmlFor={currencyId}>{copy('Валюта', 'Currency')}</label>
        <select id={currencyId} name="currency" defaultValue={defaultRoomCurrency} disabled={busy}>
          {Object.entries(roomCurrencies).map(([code, { name, nameEn, symbol }]) =>
            <option key={code} value={code}>{symbol} {copy(name, nameEn)} · {code}</option>)}
        </select>
      </div>
    </>}
  </EntryForm>
}

export function PreviewJoinForm({ room, onJoin }: {
  room: { name: string; roster: { id: string; name: string; claimed: boolean }[] }
  onJoin: (identity: { id: string } | { name: string }) => EntryResult
}) {
  const copy = useCopy()
  const [choice, setChoice] = useState('')
  const available = room.roster.filter(({ claimed }) => !claimed)
  const needsName = choice === 'new'
  const validChoice = needsName || available.some(({ id }) => id === choice)

  function submit(data: FormData) {
    if (!needsName) return onJoin({ id: choice })
    const participant = readParticipantName(data, copy)
    if (participant.error) return participant.error
    return onJoin({ name: participant.displayName })
  }

  const options = [
    ...available.map(({ id, name }) => ({ id, label: copy(`Це я — ${name}`, `That’s me — ${name}`) })),
    { id: 'new', label: copy('Мого імені немає', 'My name isn’t listed') },
  ]
  return <EntryForm
    title={copy('Приєднатися до кімнати', 'Join a room')}
    submitLabel={copy('Приєднатися', 'Join')}
    roomName={room.name}
    blocked={!validChoice}
    needsName={needsName}
    submit={submit}
  >
    {(busy, clearError) => <fieldset className="party-group" disabled={busy}>
      <legend>{copy('Як тебе записати?', 'How should we list you?')}</legend>
      {available.length === 0 && <p className="muted">
        {copy('Готових імен більше немає. Можеш додати своє.', 'No available profiles. You can add your own.')}
      </p>}
      {options.map(({ id, label }) => <label className="selection-row" key={id}>
        <input type="radio" name="identity" checked={choice === id} onChange={() => {
          setChoice(id)
          clearError()
        }} />{' '}
        <span>{label}</span>
      </label>)}
    </fieldset>}
  </EntryForm>
}

function EntryForm({
  title, submitLabel = title, submit, children, blocked, confirmation, followUp, onClose, roomName, needsName = true,
}: EntryFeedback & {
  title: string
  submitLabel?: string
  submit: (data: FormData) => EntryResult
  children: (busy: boolean, clearError: () => void) => ReactNode
  roomName?: string
  needsName?: boolean
}) {
  const copy = useCopy()
  const { search } = useLocation()
  const [error, setError] = useState<EntryError>('')
  const message = typeof error === 'string' ? error : !confirmation && error.current() && error.untilConfirmed
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (submitting.current || blocked) return
    const data = new FormData(event.currentTarget)
    submitting.current = true
    setBusy(true)
    setError('')
    try {
      const result = submit(data)
      if (typeof result === 'string') return setError(result)
      setError(await result ?? '')
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  const form = (cancel?: () => void) => (
    <form className={cancel ? 'form-stack' : 'surface panel form-stack'} onSubmit={handleSubmit}>
      {confirmation}
      {children(busy, () => setError(''))}
      {needsName && <ParticipantNameField own name="name" autoComplete="nickname" maxLength={80} readOnly={busy} required />}
      {message && <p className="field-error" role="alert">{message}</p>}
      <button className="button primary" type="submit" aria-busy={busy || undefined} disabled={busy || blocked}>
        {submitLabel}
      </button>
      {followUp}
      {cancel && <button className="button quiet" type="button" disabled={busy} onClick={cancel}>
        {copy('Скасувати', 'Cancel')}
      </button>}
      {!cancel && <small className="demo-caption">
        {copy('Локальне демо · діє в цій вкладці', 'Local demo · this tab only')}
      </small>}
    </form>
  )

  if (onClose) return <Sheet title={title} blurBackdrop closingDisabled={busy} onClose={onClose}>{form}</Sheet>
  return <main className="workspace entry" id="main" tabIndex={-1}>
    <Link className="text-action entry-back" to={{ search, hash: '#home' }}>{copy('← На головну', '← Back to home')}</Link>
    <img src={welcome} width="1152" height="648" alt="" />
    <h1 tabIndex={-1}>{title}</h1>
    {roomName !== undefined && <p>{roomName}</p>}
    {form()}
  </main>
}
