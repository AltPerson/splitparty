import { participantCount } from '../localization/participant-count'
import { useLanguage } from '../localization/language'
import { Icon } from '../shared/ui/Icon'

export function RoomParticipantIcons({ count, names }: { count: number; names?: string[] }) {
  const language = useLanguage()
  const shown = names?.length ?? Math.min(count, 3)
  const total = participantCount(count, language)
  const label = names?.length ? `${total}: ${names.join(', ')}` : total
  return <span className="membership-people" role="img" aria-label={label}>
    {Array.from({ length: shown }, (_, index) =>
      <span key={index} title={names?.[index]} aria-hidden="true"><Icon name="person" size={14} /></span>)}
    {count > shown && <span aria-hidden="true">+{count - shown}</span>}
  </span>
}
