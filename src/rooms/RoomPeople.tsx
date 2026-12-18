import type { RoomDetails } from '../api'
import { Participants } from '../participants'
import { MembershipControl } from './MembershipControl'
import { RenameFreeProfile } from './FreeProfiles'
import { ProfileInvitationButton } from './ProfileInvitationButton'

type Refresh = () => Promise<RoomDetails>

export function RoomPeople({ data, guest, refresh, finalized }: { data: RoomDetails; guest: string; refresh: Refresh; finalized: boolean }) {
  const { room, participants } = data
  type Participant = RoomDetails['participants'][number]

  function role(person: Participant) {
    if (person.id === room.participantId && room.isOrganizer) return 'Організатор'
    if (person.membershipState === 'left') return 'Вийшов із кімнати'
    if (person.membershipState === 'kicked') return 'Видалено з кімнати'
    return person.claimed ? 'У кімнаті' : 'Вільний профіль'
  }

  function memberAction(person: Participant) {
    if (person.membershipState === 'kicked') {
      if (!person.returnGranted) return 'grant'
      return person.canRevokeReturn ? 'revoke' : null
    }
    return room.isOrganizer && person.membershipState === 'active' ? 'kick' : null
  }

  function actions({ id }: { id: string }) {
    const person = participants.find(participant => participant.id === id)
    if (!person || id === room.participantId || person.membershipVersion === undefined ||
      room.membershipVersion === undefined || room.rosterVersion === undefined) return null

    const subject = { subjectId: id, subjectVersion: person.membershipVersion, name: person.displayName }
    const refreshRoster = () => void refresh().catch(() => undefined)
    if (!person.claimed) return <div className="profile-actions">
      {finalized && <ProfileInvitationButton guest={guest} roomId={room.id} profile={person} />}
      <RenameFreeProfile guest={guest} room={room} subject={person} refresh={refresh} />
      {person.canRemove && <MembershipControl guest={guest} room={room} finished={refreshRoster}
        subject={{ ...subject, action: 'remove-profile' }} />}
    </div>

    const action = memberAction(person)
    return action && <MembershipControl guest={guest} room={room} finished={refreshRoster} subject={{ ...subject, action }} />
  }

  const roster = participants.map(person => ({
    id: person.id, name: person.displayName, claimed: person.claimed, role: role(person),
  }))
  return <Participants highlightViewer viewer={room.participantId} roster={roster}
    actions={room.closedAt === null ? actions : undefined} />
}
