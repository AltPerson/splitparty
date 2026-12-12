import { sameRoomViewer } from './api'
import type { RoomDetails, RoomOverview } from './api'
import type { RoomActivityEvent } from './notification-events'

type Person = RoomDetails['participants'][number]
type Activity = { event: RoomActivityEvent; person?: string }

function participantActivity(before: Person | undefined, after: Person, localProfileAdd: boolean, isOrganizer: boolean): Activity | undefined {
  const person = after.displayName
  if (!before && after.membershipState === 'active') {
    if (after.claimed) return { event: 'roomActivityJoined', person }
    if (!localProfileAdd) return { event: 'roomActivityFreeProfile', person }
  }
  if (before?.membershipState === 'active') {
    if (after.claimed && !before.claimed && after.membershipState === 'active') return { event: 'roomActivityClaimed', person }
    if (before.claimed && after.membershipState === 'left') return { event: 'roomActivityLeft', person }
    if (before.claimed && after.membershipState === 'kicked' && !isOrganizer) return { event: 'roomActivityRemoved', person }
  }
  if (before?.claimed && after.claimed && (before.membershipState === 'left' || before.membershipState === 'kicked') &&
      after.membershipState === 'active') return { event: 'roomActivityReturned', person }
}

export function roomActivity(before: RoomOverview, after: RoomOverview, revision: number, localProfileAdd: (name: string) => boolean = () => false): Activity | undefined {
  const { room } = after
  if (before.syncRevision === undefined || before.syncRevision >= revision || after.syncRevision !== revision ||
      before.expenseLoadError || after.expenseLoadError || before.room.closedAt !== null || room.closedAt !== null ||
      !sameRoomViewer(before.room, room)) return

  const changes: Activity[] = []
  const previousPeople = new Map(before.participants.map(person => [person.id, person]))
  for (const person of after.participants) {
    if (person.id === room.participantId) continue
    const change = participantActivity(previousPeople.get(person.id), person, localProfileAdd(person.displayName), room.isOrganizer)
    if (change) changes.push(change)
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
