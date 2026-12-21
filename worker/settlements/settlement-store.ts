import { requireAllocationPolicy, type ParticipantBalance } from '../../domain/settlement'
import { expenseView, type ExpenseRow } from '../expenses/expense-store'
import { memberRows, membershipScope } from '../rooms/room-store'
import type { MemberIntent, Session } from '../rooms/room-store'

export interface SelectionEntry {
  expenseId: string
  expectedRevision: number
}

export interface RoundSummary {
  id: string
  room_id: string
  sequence: number
  finalizer_participant_id: string
  finalized_at: number
  expense_count: number
}

interface RoundDetail extends RoundSummary {
  selection: string
  balances: string
  action: 'round_finalized'
}

const summary = 'id, room_id, sequence, finalizer_participant_id, finalized_at, json_array_length(selection) AS expense_count'

export function roundView(row: RoundSummary) {
  return {
    id: row.id, roomId: row.room_id, sequence: row.sequence, finalizedByParticipantId: row.finalizer_participant_id,
    finalizedAt: row.finalized_at, expenseCount: row.expense_count,
  }
}

export function pendingExpenses(db: D1Database, room: string, session: Session) {
  const scope = membershipScope(room, session)
  return memberRows<ExpenseRow>(db, scope, db.prepare(`SELECT * FROM expenses WHERE room_id = ? AND deleted_at IS NULL
    AND settlement_round_id IS NULL
    AND EXISTS (SELECT 1 FROM rooms WHERE id = expenses.room_id AND closed_at IS NULL)
    AND EXISTS (${scope.sql}) ORDER BY id`).bind(room, ...scope.values))
}

export async function selectionExpenses(db: D1Database, room: string, selection: SelectionEntry[], session: Session, intent: MemberIntent) {
  const scope = membershipScope(room, session, { intent })
  const [expenses, departed] = await db.batch([
    db.prepare(`SELECT id,revision,deleted_at,settlement_round_id,amount,payer_id,consumer_ids,allocation_policy
      FROM expenses WHERE room_id = ? AND id IN (SELECT value FROM json_each(?))
      AND EXISTS (${scope.sql}) ORDER BY id`).bind(room, JSON.stringify(selection.map(({ expenseId }) => expenseId)), ...scope.values),
    db.prepare(`SELECT id, display_name FROM participants WHERE room_id = ? AND membership_state <> 'active'
      AND EXISTS (${scope.sql})`).bind(room, ...scope.values),
  ])
  type Selected = Pick<ExpenseRow,'id'|'revision'|'deleted_at'|'settlement_round_id'|'amount'|'payer_id'|'consumer_ids'|'allocation_policy'>
  const results = (expenses.results as Selected[]).map(row => ({
    id:row.id, revision:row.revision, deletedAt:row.deleted_at, settlementRoundId:row.settlement_round_id,
    amount:row.amount, payerId:row.payer_id, consumerIds:JSON.parse(row.consumer_ids) as string[],
    allocationPolicy:requireAllocationPolicy(row.allocation_policy),
  }))
  return { results, departed: departed.results as { id: string; display_name: string }[] }
}

export function listRounds(db: D1Database, room: string, session: Session) {
  const scope = membershipScope(room, session)
  return memberRows<RoundSummary>(db, scope, roundsQuery(db, room, scope))
}

export function roundsQuery(db: D1Database, room: string, scope: ReturnType<typeof membershipScope>, count?: { sql: string; known: number }) {
  return db.prepare(`SELECT ${summary} FROM settlement_rounds WHERE room_id = ? AND sealed = 1
    AND EXISTS (${scope.sql}) ORDER BY sequence${count ? ` LIMIT CASE WHEN (${count.sql})=? THEN 0 ELSE -1 END` : ''}`).bind(room, ...scope.values, ...(count ? [count.known] : []))
}

export async function roundDetail(db: D1Database, room: string, id: string, session: Session) {
  const scope = membershipScope(room, session)
  const [round, expenses] = await db.batch([
    db.prepare(`SELECT ${summary}, selection, balances,
      (SELECT action FROM settlement_audit WHERE room_id=settlement_rounds.room_id AND round_id=settlement_rounds.id) AS action
      FROM settlement_rounds WHERE room_id = ? AND id = ? AND sealed = 1 AND EXISTS (${scope.sql})`)
      .bind(room, id, ...scope.values),
    db.prepare(`SELECT * FROM expenses WHERE room_id = ? AND settlement_round_id = ? AND EXISTS (${scope.sql}) ORDER BY id`)
      .bind(room, id, ...scope.values),
  ])
  const row = round.results[0] as RoundDetail | undefined
  if (!row) return
  return {
    round: roundView(row), selection: JSON.parse(row.selection) as SelectionEntry[],
    expenses: (expenses.results as ExpenseRow[]).map(expenseView),
    balances: JSON.parse(row.balances) as ParticipantBalance[],
    audit: { action: row.action, actorParticipantId: row.finalizer_participant_id, occurredAt: row.finalized_at },
  }
}

export async function finalizeRound(
  db: D1Database, { room, session, actor, selection, balances, intent }: {
    room: string; session: Session; actor: string; selection: SelectionEntry[]
    balances: readonly ParticipantBalance[]; intent: MemberIntent
  },
) {
  const id = crypto.randomUUID()
  const scope = membershipScope(room, session, { intent, organizer: true })
  const [insert, saved] = await db.batch<RoundSummary>([
    db.prepare(`INSERT INTO settlement_rounds (id, room_id, sequence, finalizer_participant_id, finalizer_guest_id,
        finalized_at, selection, balances)
      SELECT ?, ?, (SELECT coalesce(max(sequence), 0) + 1 FROM settlement_rounds WHERE room_id = ?),
        ?, ?, unixepoch(), ?, ? WHERE ? = (${scope.sql})`)
      .bind(id, room, room, actor, session.guestId, JSON.stringify(selection), JSON.stringify(balances), actor, ...scope.values),
    db.prepare(`SELECT ${summary} FROM settlement_rounds WHERE id = ? AND sealed = 1`).bind(id),
  ])
  if (!saved.results.length && insert.meta.changes > 0) throw new Error('Settlement write returned no sealed round')
  return saved.results[0]
}

export function settlementWriteFailure(error: unknown) {
  const message = error instanceof Error ? error.message : ''
  for (const code of ['room_not_found', 'room_closed', 'beta_finalized', 'settlement_selection_conflict'] as const) {
    if (message.includes(code)) return code
  }
  if (message.includes('settlement_actor_required')) return 'room_not_found'
  return 'settlement_operation_failed'
}
