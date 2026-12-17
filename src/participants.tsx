import type { ReactNode } from 'react'
import { useCopy } from './language'
import { people } from './demo'
import type { DemoPerson } from './demo'
import { Person } from './ui'

export function Participants({
  roster = people,
  viewer,
  highlightViewer = false,
  actions,
}: {
  roster?: DemoPerson[];
  viewer?: string;
  highlightViewer?: boolean;
  actions?: (person: DemoPerson) => ReactNode;
}) {
  const copy = useCopy();
  const roles: Record<string, string> = {
    'Організатор': 'Organizer',
    'У кімнаті': 'In the room',
    'Вільний профіль': 'Available profile',
    'Вийшов із кімнати': 'Left the room',
    'Вже не в кімнаті': 'No longer in the room',
    'Видалено з кімнати': 'Removed from the room',
  };
  const ordered = highlightViewer ? [...roster].sort((a, b) => Number(b.id === viewer) - Number(a.id === viewer)) : roster;
  return (
    <ul className="surface list roster people-roster">
      {ordered.map((participant) => (
        <li key={participant.id} className={highlightViewer && participant.id === viewer ? "roster-self" : undefined}>
          <Person
            id={participant.id}
            participant={participant}
            viewer={viewer}
          />
          <small className={participant.claimed ? undefined : "unclaimed"}>
            {copy(participant.role, roles[participant.role] ?? participant.role)}
          </small>
          {actions?.(participant)}
        </li>
      ))}
    </ul>
  );
}
