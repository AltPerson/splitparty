import { useId, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { defaultRoomCurrency, isRoomCurrency, roomCurrencies } from '../../domain/room-currency'
import { newParticipantName, newRoomLabel } from '../../domain/room-names'
import { useCopy } from '../localization/language'
import { ParticipantNameField } from '../shared/ui/ParticipantNameField'
import { Sheet } from '../shared/ui/Sheet'
import type { CreateRoomRequest } from './api/create-room'

type EntryError = string | { untilConfirmed: string; current: () => boolean }
type EntryResult = EntryError | void | Promise<EntryError | void>
type EntryFeedback = {
  blocked?: boolean
  confirmation?: ReactNode
  followUp?: ReactNode
  onClose: () => void
}

function readParticipantName(data: FormData, copy: ReturnType<typeof useCopy>) {
  const participant = newParticipantName(String(data.get('name') ?? ''))
  if (!participant) return { error: copy('Введи ім’я до 80 символів.', 'Enter a name of up to 80 characters.') }
  return { displayName: participant.display }
}

export type CreateRoomInput = Required<CreateRoomRequest>

export function CreateRoomForm({ onCreate, blocked, confirmation, followUp, onClose }: EntryFeedback & {
  onCreate: (input: CreateRoomInput) => EntryResult
}) {
  const copy = useCopy()
  const currencyId = useId()
  const [error, setError] = useState<EntryError>('')
  const message = typeof error === 'string' ? error : !confirmation && error.current() && error.untilConfirmed
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const title = copy('Створити кімнату', 'Create a room')

  function submit(data: FormData) {
    const participant = readParticipantName(data, copy)
    if (participant.error) return participant.error
    const name = newRoomLabel(String(data.get('room') ?? ''))
    if (!name) return copy('Введи назву кімнати до 80 символів.', 'Enter a room name of up to 80 characters.')
    const currency = data.get('currency')
    if (!isRoomCurrency(currency)) return copy('Обери валюту кімнати.', 'Choose a room currency.')
    return onCreate({ name, displayName: participant.displayName, currency })
  }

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

  return <Sheet title={title} blurBackdrop closingDisabled={busy} onClose={onClose}>
    {cancel => <form className="form-stack" onSubmit={handleSubmit}>
      {confirmation}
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
      <ParticipantNameField own name="name" autoComplete="nickname" maxLength={80} readOnly={busy} required />
      {message && <p className="field-error" role="alert">{message}</p>}
      <button className="button primary" type="submit" aria-busy={busy || undefined} disabled={busy || blocked}>
        {title}
      </button>
      {followUp}
      <button className="button quiet" type="button" disabled={busy} onClick={cancel}>
        {copy('Скасувати', 'Cancel')}
      </button>
    </form>}
  </Sheet>
}
