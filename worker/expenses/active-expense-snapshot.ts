import { calculationQuery, calculationView } from '../calculations/calculation-store'
import { expenseView, type ExpenseRow } from './expense-store'
import { finalizedExpenseCount, membershipScope, roomDetailsQuery, type RoomDetailRow, type Session } from '../rooms/room-store'
import { roundsQuery, roundView, type RoundSummary } from '../settlements/settlement-store'

type SnapshotOptions = { knownFinalized?: number; pairedHistory?: boolean; personalHint?: string | null }

// All reads share a D1 transaction. A matching count is sufficient because sealed
// expenses cannot change or disappear while the room remains accessible.
export async function activeExpenseSnapshot(
  db: D1Database, room: string, session: Session,
  { knownFinalized, pairedHistory = false, personalHint }: SnapshotOptions = {},
) {
  const scope = membershipScope(room, session)
  const count = 'SELECT ' + finalizedExpenseCount + ' AS total'
  const queries = [
    roomDetailsQuery(db, room, session),
    db.prepare(count).bind(room),
    db.prepare(`SELECT * FROM expenses INDEXED BY expenses_pending_by_room WHERE room_id=? AND deleted_at IS NULL
      AND settlement_round_id IS NULL AND EXISTS (${scope.sql}) ORDER BY created_at DESC,id DESC`).bind(room,...scope.values),
  ]
  const history = knownFinalized !== undefined || pairedHistory
  const includePersonal = personalHint !== undefined
  const historyStart = queries.length
  if (history) queries.push(
    roundsQuery(db, room, scope, pairedHistory && knownFinalized !== undefined ? { sql: count, known: knownFinalized } : undefined),
    db.prepare(`SELECT * FROM expenses WHERE room_id=?1 AND settlement_round_id IS NOT NULL
      AND EXISTS (${scope.sql}) ORDER BY created_at DESC,id DESC
      LIMIT CASE WHEN (${count})=? THEN 0 ELSE -1 END`).bind(room, ...scope.values, knownFinalized ?? -1),
  )
  const personalIndex = queries.length
  if (includePersonal) queries.push(calculationQuery(db, room, scope, personalHint))

  const batch = await db.batch<unknown>(queries)
  if (batch.length !== queries.length || batch.some(group => !Array.isArray(group.results))) {
    throw new Error('Incomplete active expense snapshot')
  }
  const [details, total, pending] = batch
  if (!details.results.length) return null
  const countRow = total.results[0]
  const finalizedCount = countRow && typeof countRow === 'object' && 'total' in countRow ? countRow.total : undefined
  if (total.results.length !== 1 || typeof finalizedCount !== 'number' || !Number.isSafeInteger(finalizedCount) || finalizedCount < 0) {
    throw new Error('Invalid finalized expense count')
  }

  const personal = includePersonal ? batch[personalIndex].results : undefined
  if (personal && personal.length !== 1) return null
  const viewer = details.results[0] as RoomDetailRow
  const snapshot = {
    details: details.results as RoomDetailRow[],
    expenses: (pending.results as ExpenseRow[]).map(expenseView),
    finalizedCount,
    syncRevision: viewer.sync_revision,
    expenseUsage: { additions: viewer.expense_additions, edits: viewer.expense_edits },
    ...(personal && { personal: calculationView(room, personal[0]) }),
  }
  if (!history) return snapshot
  const [rounds, sealed] = batch.slice(historyStart, personalIndex)
  const unchanged = knownFinalized === finalizedCount
  return {
    ...snapshot,
    rounds: pairedHistory && unchanged ? null : (rounds.results as RoundSummary[]).map(roundView),
    finalized: unchanged ? null : (sealed.results as ExpenseRow[]).map(expenseView),
  }
}
