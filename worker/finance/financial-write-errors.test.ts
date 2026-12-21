import { expect, test } from 'vitest'
import { expenseWriteFailure } from '../expenses/expense-store'
import { settlementWriteFailure } from '../settlements/settlement-store'

test('an expense reference failure cannot override a hidden room or expose an unknown D1 error', () => {
  expect(expenseWriteFailure(new Error('D1_ERROR: invalid_expense_references'))).toBe('invalid_participants')
  expect(expenseWriteFailure(new Error('invalid_expense_references room_not_found'))).toBe('room_not_found')
  expect(expenseWriteFailure(new Error('unrelated constraint'))).toBe('expense_operation_failed')
  expect(expenseWriteFailure('beta_finalized')).toBe('expense_operation_failed')
})

test('settlement refusals preserve actor privacy and the closed-room conflict priority', () => {
  expect(settlementWriteFailure(new Error('settlement_actor_required'))).toBe('room_not_found')
  expect(settlementWriteFailure(new Error('settlement_selection_conflict room_closed'))).toBe('room_closed')
  expect(settlementWriteFailure(new Error('settlement_selection_conflict'))).toBe('settlement_selection_conflict')
  expect(settlementWriteFailure(null)).toBe('settlement_operation_failed')
})
