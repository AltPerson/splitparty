import { newAllocationPolicy } from '../../../domain/settlement'
import { expenseMutation, expenseResponse } from './expenses'
import type { RoomExpense } from '../../api'
import type { ExpenseAttempt } from '../../expense-attempt'

type CreateExpenseRequest = {
  guest: string
  roomId: string
  attempt: ExpenseAttempt
  includeOverview?: boolean
}

export function createExpense({ guest, roomId, attempt, includeOverview }: CreateExpenseRequest) {
  const acceptsExpense = expenseResponse(roomId, { allocationPolicy: newAllocationPolicy })

  // A replay can return the current row after edits or settlement.
  function acceptsReceipt(value: unknown): value is { expense: RoomExpense } {
    return acceptsExpense(value) && value.expense.createdByParticipantId === attempt.participantId &&
      value.expense.deletedAt === null
  }

  return expenseMutation({
    roomId,
    guest,
    method: 'POST',
    operationId: attempt.operationId,
    intent: attempt,
    body: attempt.input,
    includeOverview,
    acceptsReceipt,
  })
}
