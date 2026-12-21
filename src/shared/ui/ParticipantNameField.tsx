import { useId } from 'react'
import type { ComponentProps } from 'react'
import { useCopy } from '../../localization/language'

export function ParticipantNameField({ own = false, ...input }:
  Omit<ComponentProps<'input'>, 'id' | 'placeholder'> & { own?: boolean }) {
  const copy = useCopy()
  const id = useId()
  return <div className="field">
    <label htmlFor={id}>{own ? copy('Як тебе називати?', 'What should we call you?') :
      copy('Ім’я або нікнейм', 'Name or nickname')}</label>
    <input {...input} id={id} placeholder={copy('Наприклад, Влад або Бонд', 'For example, Vlad or Bond')} />
  </div>
}
