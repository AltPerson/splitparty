import { attemptAfterFailure, needsLegacyReview } from './expense-attempt'
import type { ExpenseAttempt } from './expense-attempt'
import { useState } from 'react'
import { useApiCopy, useCopy } from '../localization/language'
import { ApiError, isAmbiguousWrite } from '../transport/api'
import type { ExpenseFields, RoomDetails } from '../transport/api'

export type Purchase = { kind: 'create'; draft: ExpenseFields } | { kind: 'retry'; attempt: ExpenseAttempt }
export type SaveAttempt = (attempt?: ExpenseAttempt | 'unknown') => void

export function usePurchaseAttempt({ guest, openedRoom, room, saveAttempt, setError }: {
  guest: string; openedRoom: RoomDetails['room']; room: RoomDetails['room']; saveAttempt: SaveAttempt
  setError: (message: string) => void
}) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const [upgradeRequired, setUpgradeRequired] = useState(false)

  function prepare(write: Purchase) {
    if (write.kind !== 'create') return write

    const { participantId, membershipVersion } = openedRoom
    const { rosterVersion } = room
    if (membershipVersion === undefined || rosterVersion === undefined) {
      setError(apiMessage(new ApiError(409, 'membership_changed')))
      return
    }
    const attempt = { participantId, membershipVersion, rosterVersion, operationId: crypto.randomUUID(), input: write.draft }
    saveAttempt(attempt)
    return { kind: write.kind, attempt }
  }

  function confirmed(kind: Purchase['kind']) {
    const keepWarning = kind === 'retry' && needsLegacyReview(guest, room.id)
    saveAttempt(keepWarning ? 'unknown' : undefined)
  }

  function handleFailure(kind: Purchase['kind'], failure: unknown) {
    const outcome = attemptAfterFailure(failure, kind)
    setUpgradeRequired(outcome === 'upgrade')
    if (outcome === 'keep' || outcome === 'upgrade') {
      setError(outcome === 'upgrade'
        ? copy('Версії різняться. Повтори спробу після оновлення сервера.', 'Versions differ. Retry after the server is updated.')
        : apiMessage(failure))
      return 'handled'
    }
    saveAttempt(outcome === 'warn' ? 'unknown' : undefined)
    if (outcome === 'warn' && !isAmbiguousWrite(failure)) {
      setError(copy('Склад кімнати змінився. Попередня покупка могла зберегтися. Перевір список витрат.',
        'Room membership changed. The purchase may already be saved. Check the expense list.'))
      return 'refreshRoster'
    }
    return 'continue'
  }

  return { prepare, confirmed, handleFailure, upgradeRequired }
}
