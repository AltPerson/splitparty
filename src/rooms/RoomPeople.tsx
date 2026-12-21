import type { ReactNode } from 'react'
import type { RoomDetails, RoomOverview, RoomParticipant } from '../transport/api'
import { useCopy } from '../localization/language'
import { Participants } from './Participants'
import { Sheet } from '../shared/ui/Sheet'
import { AddRoomPerson, RenameFreeProfile, useProfileWrite } from './FreeProfiles'
import { MembershipControl } from './MembershipControl'
import { ProfileInvitationButton } from './ProfileInvitationButton'

type Refresh = () => Promise<RoomDetails>

export function RoomPeople({ data, guest, refresh, onMembershipChange, canAdd, onClose, children }: {
  data: RoomOverview
  guest: string
  refresh: Refresh
  onMembershipChange: () => void
  canAdd: boolean
  onClose: () => void
  children: ReactNode
}) {
  const copy = useCopy()
  const addition = useProfileWrite(refresh)
  const finalized = data.finalizedCount > 0
  const { room } = data

  function memberAction(person: RoomParticipant) {
    if (person.membershipState === 'kicked') {
      if (!person.returnGranted) return 'grant'
      return person.canRevokeReturn ? 'revoke' : null
    }
    return room.isOrganizer && person.membershipState === 'active' ? 'kick' : null
  }

  function actions(person: RoomParticipant) {
    const { id } = person
    if (id === room.participantId || person.membershipVersion === undefined ||
      room.membershipVersion === undefined || room.rosterVersion === undefined) return null

    const subject = { subjectId: id, subjectVersion: person.membershipVersion, name: person.displayName }
    if (!person.claimed) return <div className="profile-actions">
      {finalized && <ProfileInvitationButton guest={guest} roomId={room.id} profile={person} />}
      <RenameFreeProfile guest={guest} room={room} subject={person} refresh={refresh} />
      {person.canRemove && <MembershipControl guest={guest} room={room} finished={onMembershipChange}
        subject={{ ...subject, action: 'remove-profile' }} />}
    </div>

    const action = memberAction(person)
    return action && <MembershipControl guest={guest} room={room} finished={onMembershipChange} subject={{ ...subject, action }} />
  }

  return <Sheet title={copy('Люди', 'People')} closingDisabled={addition.busy} onClose={onClose}>
    {() => <div className="form-stack">
      {room.closedAt === null && !finalized && <AddRoomPerson guest={guest} data={data} refresh={refresh}
        available={canAdd} operation={addition} />}
      <Participants data={data} actions={room.closedAt === null ? actions : undefined} />
      {children}
    </div>}
  </Sheet>
}
