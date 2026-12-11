import { useId } from 'react'
import type { ComponentProps } from 'react'
import { useCopy } from './language'

export function ParticipantNameField({ own = false, 'aria-describedby': describedBy, ...input }:
  Omit<ComponentProps<'input'>, 'id' | 'placeholder'> & { own?: boolean }) {
  const copy = useCopy()
  const id = useId()
  const hintId = id + '-hint'
  const description = own ? [hintId, describedBy].filter(Boolean).join(' ') : describedBy
  return <div className="field">
    <label htmlFor={id}>{own ? copy('Як тебе називати?', 'What should we call you?') :
      copy('Ім’я або нікнейм', 'Name or nickname')}</label>
    <input {...input} id={id} placeholder={copy('Наприклад, Лис', 'For example, Fox')} aria-describedby={description} />
    {own && <small id={hintId} className="participant-name-hint">
      {copy('Обери ім’я або нікнейм, як тобі зручніше.', 'Use any name or nickname you like.')}
    </small>}
  </div>
}
