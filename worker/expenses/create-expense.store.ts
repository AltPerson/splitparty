import { newAllocationPolicy } from '../../domain/settlement'
import type { ExpenseInput, ExpenseRow } from './expense-store'
import { membershipScope } from '../rooms/room-store'
import type { MemberIntent, Session } from '../rooms/room-store'

type CreateExpenseInput = {
  room: string
  actor: string
  session: Session
  intent: MemberIntent
  input: ExpenseInput
  operationId: string
  operationHash: string
}

type CreateExpenseResult =
  | { kind: 'created'; expense: ExpenseRow }
  | { kind: 'replayed'; expense: ExpenseRow }
  | { kind: 'conflict' }
  | { kind: 'deleted' }
  | { kind: 'unavailable' }

export async function createExpense(db: D1Database, purchase: CreateExpenseInput): Promise<CreateExpenseResult> {
  const { room, actor, session, intent, input, operationId, operationHash } = purchase
  const scope = membershipScope(room, session, { intent })
  const created = await db.prepare(`INSERT INTO expenses (id, room_id, description, amount, payer_id, consumer_ids,
      creator_id, last_actor_id, created_at, updated_at, revision, allocation_policy, operation_id, operation_hash)
    SELECT ?, id, ?, ?, ?, ?, ?, ?, unixepoch(), unixepoch(), 1, ?, ?, ? FROM rooms
    WHERE id = ? AND closed_at IS NULL AND deleted_at IS NULL AND ? = (${scope.sql})
      AND NOT EXISTS (SELECT 1 FROM expenses WHERE room_id = rooms.id AND creator_id = ? AND operation_id = ?)
    RETURNING *`)
    .bind(crypto.randomUUID(), input.description, input.amount, input.payerId, JSON.stringify(input.consumerIds), actor, actor,
      newAllocationPolicy, operationId, operationHash, room, actor, ...scope.values, actor, operationId)
    .first<ExpenseRow>()
  if (created) return { kind: 'created', expense: created }

  // Closure blocks new purchases. For a replay, recheck live access and both versions in the lookup itself.
  const original = await db.prepare(`SELECT * FROM expenses WHERE room_id = ? AND creator_id = ? AND operation_id = ?
    AND creator_id = (${scope.sql})`)
    .bind(room, actor, operationId, ...scope.values).first<ExpenseRow & { operation_hash: string }>()
  if (!original) return { kind: 'unavailable' }
  if (original.operation_hash !== operationHash) return { kind: 'conflict' }
  if (original.deleted_at !== null) return { kind: 'deleted' }
  return { kind: 'replayed', expense: original }
}
