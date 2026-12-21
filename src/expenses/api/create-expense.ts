import { newAllocationPolicy } from '../../../domain/settlement'
import { expenseMutation, expenseResponse } from './expenses'
import type { ExpenseAttempt } from '../../expense-attempt'

type CreateExpenseRequest = {
  guest: string
  roomId: string
  attempt: ExpenseAttempt
  includeOverview?: boolean
}

export function createExpense({ guest, roomId, attempt, includeOverview }: CreateExpenseRequest) {
  return expenseMutation({
    roomId,
    guest,
    method: 'POST',
    operationId: attempt.operationId,
    intent: attempt,
    body: attempt.input,
    includeOverview,
    // A replay can return the current row after edits or settlement.
    acceptsReceipt: expenseResponse(roomId, { allocationPolicy: newAllocationPolicy, creatorId: attempt.participantId }),
  })
}
