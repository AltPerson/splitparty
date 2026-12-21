import { sameRoomViewer } from '../transport/api'
import type { RoomDetails, RoomOverview } from '../transport/api'
import type { FreeProfileChange } from '../rooms/api/free-profiles'
import type { RoomActivityEvent } from '../notifications/notification-events'

type Person = RoomDetails['participants'][number]
type Activity = { event: RoomActivityEvent; person?: string; previousPerson?: string }

function participantActivity(before: Person | undefined, after: Person, localProfileChange: (change: FreeProfileChange) => boolean, isOrganizer: boolean): Activity | undefined {
  const person = after.displayName
  if (!before && after.membershipState === 'active') {
    if (after.claimed) return { event: 'roomActivityJoined', person }
    if (!localProfileChange(['add', person])) return { event: 'roomActivityFreeProfile', person }
  }
  if (before?.membershipState === 'active') {
    if (!before.claimed && !after.claimed && after.membershipState === 'active' && before.displayName !== person &&
        !localProfileChange(['rename', after.id, person])) {
      return { event: 'roomActivityFreeProfileRenamed', person, previousPerson: before.displayName }
    }
    if (after.claimed && !before.claimed && after.membershipState === 'active') return { event: 'roomActivityClaimed', person }
    if (before.claimed && after.membershipState === 'left') return { event: 'roomActivityLeft', person }
    if (before.claimed && after.membershipState === 'kicked' && !isOrganizer) return { event: 'roomActivityRemoved', person }
  }
  if (before?.claimed && after.claimed && (before.membershipState === 'left' || before.membershipState === 'kicked') &&
      after.membershipState === 'active') return { event: 'roomActivityReturned', person }
}

export function roomActivity(before: RoomOverview, after: RoomOverview, revision: number, localProfileChange: (change: FreeProfileChange) => boolean = () => false): Activity | undefined {
  const { room } = after
  if (before.syncRevision === undefined || before.syncRevision >= revision || after.syncRevision !== revision ||
      before.expenseLoadError || after.expenseLoadError || before.room.closedAt !== null || room.closedAt !== null ||
      !sameRoomViewer(before.room, room)) return

  const changes: Activity[] = []
  const previousPeople = new Map(before.participants.map(person => [person.id, person]))
  for (const person of after.participants) {
    const previous = previousPeople.get(person.id)
    previousPeople.delete(person.id)
    if (person.id === room.participantId) continue
    const change = participantActivity(previous, person, localProfileChange, room.isOrganizer)
    if (change) changes.push(change)
  }
  for (const person of previousPeople.values()) {
    if (!person.claimed && person.membershipState === 'active' && !localProfileChange(['remove', person.id])) {
      changes.push({ event: 'roomActivityFreeProfileRemoved', person: person.displayName })
    }
  }

  if (after.finalizedCount > before.finalizedCount) {
    if (!room.isOrganizer) changes.push({ event: 'roomActivitySettled' })
  } else {
    const previousExpenses = new Map(before.pending.map(expense => [expense.id, expense]))
    for (const expense of after.pending) {
      const previous = previousExpenses.get(expense.id)
      previousExpenses.delete(expense.id)
      // The server only allows the creator to edit or delete their expenses.
      if (expense.createdByParticipantId === room.participantId) continue
      if (!previous) changes.push({ event: 'roomActivityExpenseAdded' })
      else if (expense.revision > previous.revision) changes.push({ event: 'roomActivityExpenseEdited' })
    }
    for (const expense of previousExpenses.values()) {
      if (expense.createdByParticipantId !== room.participantId) changes.push({ event: 'roomActivityExpenseDeleted' })
    }
  }

  if (changes.length === 0) return
  return changes.length === 1 && revision === before.syncRevision + 1 ? changes[0] : { event: 'roomActivityUpdated' }
}
