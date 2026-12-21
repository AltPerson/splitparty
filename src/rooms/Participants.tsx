import type { ReactNode } from 'react'
import type { RoomDetails, RoomParticipant } from '../transport/api'
import { useCopy, useLanguage } from '../localization/language'
import { participantLabel } from '../localization/participant-label'

export function Participants({ data, actions }: {
  data: RoomDetails
  actions?: (person: RoomParticipant) => ReactNode
}) {
  const copy = useCopy()
  const language = useLanguage()
  const { room, participants } = data
  const viewer = room.participantId

  function role(person: RoomParticipant) {
    if (person.id === viewer && room.isOrganizer) return copy('Організатор', 'Organizer')
    if (person.membershipState === 'left') return copy('Вийшов із кімнати', 'Left the room')
    if (person.membershipState === 'kicked') return copy('Видалено з кімнати', 'Removed from the room')
    return person.claimed ? copy('У кімнаті', 'In the room') : copy('Вільний профіль', 'Available profile')
  }

  const ordered = [...participants].sort((a, b) => Number(b.id === viewer) - Number(a.id === viewer))
  return <ul className="surface list roster people-roster">
    {ordered.map(person => <li key={person.id} className={person.id === viewer ? 'roster-self' : undefined}>
      <span className="person" dir="auto">{participantLabel(person.id, viewer, person, language)}</span>
      <small className={person.claimed ? undefined : 'unclaimed'}>{role(person)}</small>
      {actions?.(person)}
    </li>)}
  </ul>
}
