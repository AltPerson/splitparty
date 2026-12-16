import { calculationQuery, calculationView } from './calculation-store'
import { roundsQuery, roundView } from './settlement-store'
import type { RoundSummary } from './settlement-store'
import { newAllocationPolicy, requireAllocationPolicy } from '../domain/settlement'
import type { Expense } from '../domain/settlement'
import { finalizedExpenseCount, freeProfileRemovable, memberRows, membershipScope, roomDetailsQuery } from './room-store'
import type { MemberIntent, RoomDetailRow, Session } from './room-store'

export type ExpenseInput = Omit<Expense, 'allocationPolicy'> & { description: string }

export interface ExpenseRow {
  id: string
  room_id: string
  description: string
  amount: number
  payer_id: string
  consumer_ids: string
  allocation_policy: string
  creator_id: string
  created_at: number
  updated_at: number
  revision: number
  deleted_at: number | null
  settlement_round_id: string | null
}

export function expenseView(row: ExpenseRow) {
  return {
    id: row.id, roomId: row.room_id, description: row.description, amount: row.amount,
    allocationPolicy: requireAllocationPolicy(row.allocation_policy),
    payerId: row.payer_id, consumerIds: JSON.parse(row.consumer_ids) as string[], createdByParticipantId: row.creator_id,
    createdAt: row.created_at, updatedAt: row.updated_at, revision: row.revision, deletedAt: row.deleted_at,
    settlementRoundId: row.settlement_round_id,
  }
}

export function expenseRecoveryView(row: ExpenseRow) {
  return row.deleted_at === null ? expenseView(row) : {
    id: row.id, roomId: row.room_id, revision: row.revision, deletedAt: row.deleted_at,
  }
}

function expenseListQuery(db: D1Database, room: string, scope: ReturnType<typeof membershipScope>) {
  return db.prepare(`SELECT * FROM (
    SELECT * FROM expenses WHERE room_id=?1 AND deleted_at IS NULL AND settlement_round_id IS NULL
    UNION ALL SELECT * FROM expenses WHERE room_id=?1 AND settlement_round_id IS NOT NULL
  ) WHERE EXISTS (${scope.sql}) ORDER BY created_at DESC,id DESC`).bind(room,...scope.values)
}

export function listExpenses(db: D1Database, room: string, session: Session) {
  const scope = membershipScope(room, session)
  return memberRows<ExpenseRow>(db, scope, expenseListQuery(db, room, scope))
}

export async function readExpenseSync(db: D1Database, room: string, session: Session) {
  const scope = membershipScope(room, session)
  const [details, list] = await db.batch([
    roomDetailsQuery(db, room, session),
    expenseListQuery(db, room, scope),
  ])
  return { details: details.results as RoomDetailRow[], expenses: list.results as ExpenseRow[] }
}

// All reads share a D1 transaction. A matching count is sufficient because sealed
// expenses cannot change or disappear while the room remains accessible.
export async function activeExpenseSnapshot(db: D1Database, room: string, session: Session, knownFinalized?: number, pairedHistory = false, personalHint?: string | null) {
  const scope = membershipScope(room, session)
  const count = 'SELECT ' + finalizedExpenseCount + ' AS total'
  const queries = [
    roomDetailsQuery(db, room, session),
    db.prepare(count).bind(room),
    db.prepare(`SELECT * FROM expenses INDEXED BY expenses_pending_by_room WHERE room_id=? AND deleted_at IS NULL
      AND settlement_round_id IS NULL AND EXISTS (${scope.sql}) ORDER BY created_at DESC,id DESC`).bind(room,...scope.values),
  ]
  if (knownFinalized !== undefined || pairedHistory) queries.push(
    roundsQuery(db, room, scope, pairedHistory && knownFinalized !== undefined ? { sql: count, known: knownFinalized } : undefined),
    db.prepare(`SELECT * FROM expenses WHERE room_id=?1 AND settlement_round_id IS NOT NULL
      AND EXISTS (${scope.sql}) ORDER BY created_at DESC,id DESC
      LIMIT CASE WHEN (${count})=? THEN 0 ELSE -1 END`).bind(room,...scope.values,knownFinalized ?? -1),
  )
  if (personalHint !== undefined) queries.push(calculationQuery(db,room,scope,personalHint))
  const [details, total, pending, ...extra] = await db.batch(queries)
  const personal = personalHint !== undefined ? extra.pop()?.results[0] : undefined
  const [rounds, sealed] = extra
  if (!details.results.length || (personalHint !== undefined && !personal)) return null
  const { total: finalizedCount } = total.results[0] as { total: number }
  const viewer = details.results[0] as RoomDetailRow
  return {
    details: details.results as RoomDetailRow[], expenses: (pending.results as ExpenseRow[]).map(expenseView), finalizedCount,
    syncRevision: viewer.sync_revision, expenseUsage: { additions: viewer.expense_additions, edits: viewer.expense_edits },
    ...(personal !== undefined && { personal:calculationView(room,personal) }),
    ...(rounds && { rounds: pairedHistory && knownFinalized === finalizedCount ? null : (rounds.results as unknown as RoundSummary[]).map(roundView),
      finalized: knownFinalized === finalizedCount ? null : (sealed.results as ExpenseRow[]).map(expenseView) }),
  }
}

// A one-step expense mutation leaves names, membership and sealed history
// intact. If removal eligibility changed, an old client has no hint, or the
// roster changed, the caller reads the full snapshot from D1.
export async function readExpenseChange(db: D1Database, room: string, session: Session, base: number, freeFlags?: string, personalHint?: string | null) {
  const scope = membershipScope(room, session)
  const sameFreeProfiles = freeFlags === undefined
    ? 'NOT EXISTS (SELECT 1 FROM participants WHERE room_id=r.id AND guest_id IS NULL)'
    : `(SELECT group_concat(removable, '') FROM (
        SELECT (${freeProfileRemovable}) AS removable FROM participants roster
        WHERE roster.room_id=r.id AND roster.guest_id IS NULL ORDER BY roster.id
      )) = ?`
  const change = db.prepare(`SELECT r.sync_revision AS current_revision, r.expense_additions, r.expense_edits,
      p.id AS viewer, p.membership_version, e.*
    FROM rooms r JOIN participants p ON p.room_id=r.id AND p.id=(${scope.sql})
    LEFT JOIN expenses e ON e.room_id=r.id AND e.id=r.last_expense_id AND r.sync_revision<>?
    WHERE r.id=? AND (r.sync_revision=? OR
      (r.sync_revision=?+1 AND r.last_expense_revision=r.sync_revision AND e.id IS NOT NULL
       AND ${sameFreeProfiles}))`)
    .bind(...scope.values, base, room, base, base, ...(freeFlags === undefined ? [] : [freeFlags]))
  type DeltaRow = ExpenseRow & {
    current_revision:number; expense_additions:number; expense_edits:number; viewer:string; membership_version:number
  }
  let row: DeltaRow | null
  let personal
  if (personalHint !== undefined) {
    const [delta, calculation] = await db.batch([change,calculationQuery(db,room,scope,personalHint)])
    row = delta.results[0] as DeltaRow | undefined ?? null
    if (!row || !calculation.results[0]) return null
    personal = calculationView(room,calculation.results[0])
  } else {
    row = await change.first<DeltaRow>()
  }
  if (!row) return null
  return { baseRevision: base, syncRevision: row.current_revision, viewer: row.viewer, membershipVersion: row.membership_version,
    expenseUsage: { additions: row.expense_additions, edits: row.expense_edits },
    ...(personal && {personal}),
    change: row.current_revision === base ? null : expenseRecoveryView(row) }
}

export function readExpense(db: D1Database, room: string, id: string, session: Session) {
  const scope = membershipScope(room, session)
  return db.prepare(`SELECT * FROM expenses WHERE room_id = ? AND id = ? AND EXISTS (${scope.sql})`)
    .bind(room, id, ...scope.values).first<ExpenseRow>()
}

export function createExpense(db: D1Database, room: string, actor: string, input: ExpenseInput, session: Session, intent: MemberIntent, operation: { id: string; hash: string }) {
  const scope = membershipScope(room, session, { intent })
  return db.prepare(`INSERT INTO expenses (id, room_id, description, amount, payer_id, consumer_ids,
      creator_id, last_actor_id, created_at, updated_at, revision, allocation_policy, operation_id, operation_hash)
    SELECT ?, id, ?, ?, ?, ?, ?, ?, unixepoch(), unixepoch(), 1, ?, ?, ? FROM rooms
    WHERE id = ? AND closed_at IS NULL AND deleted_at IS NULL AND ? = (${scope.sql})
      AND NOT EXISTS (SELECT 1 FROM expenses WHERE room_id = rooms.id AND creator_id = ? AND operation_id = ?)
    RETURNING *`)
    .bind(crypto.randomUUID(), input.description, input.amount, input.payerId, JSON.stringify(input.consumerIds), actor, actor,
      newAllocationPolicy, operation.id, operation.hash, room, actor, ...scope.values, actor, operation.id)
    .first<ExpenseRow>()
}

// A skipped insert may be a replay or a lost authorization. Check both in the same read.
export function recoverExpense(db: D1Database, room: string, actor: string, operationId: string, session: Session, intent: MemberIntent) {
  const scope = membershipScope(room, session, { intent })
  return db.prepare(`SELECT * FROM expenses WHERE room_id = ? AND creator_id = ? AND operation_id = ?
    AND creator_id = (${scope.sql})`)
    .bind(room, actor, operationId, ...scope.values).first<ExpenseRow & { operation_hash: string }>()
}

export async function changeExpense(
  db: D1Database, room: string, id: string, actor: string, expectedRevision: number,
  session: Session, intent: MemberIntent, input?: ExpenseInput,
) {
  const scope = membershipScope(room, session, { intent })
  const details = membershipScope(room, session)
  const edit = input
    ? ['description = ?, amount = ?, payer_id = ?, consumer_ids = ?', input.description, input.amount, input.payerId, JSON.stringify(input.consumerIds)] as const
    : ['deleted_at = MAX(unixepoch(), updated_at)'] as const
  const [assignments, ...values] = edit
  const different = input ? 'AND (description<>?1 OR amount<>?2 OR payer_id<>?3 OR json(consumer_ids)<>?4)' : ''
  const results = await db.batch<ExpenseRow & { closed_at: number | null; can_edit?: number }>([
    db.prepare(`UPDATE expenses SET ${assignments}, updated_at = MAX(unixepoch(), updated_at),
        last_actor_id = ?, revision = revision + 1
      WHERE room_id = ? AND id = ? AND revision = ? AND deleted_at IS NULL AND settlement_round_id IS NULL
        AND creator_id = ?
        AND EXISTS (SELECT 1 FROM rooms WHERE id = expenses.room_id AND closed_at IS NULL)
        AND ? = (${scope.sql}) ${different} RETURNING *`)
      .bind(...values, actor, room, id, expectedRevision, actor, actor, ...scope.values),
    db.prepare(`SELECT e.*, r.closed_at ${input ? `, EXISTS (${scope.sql}) AS can_edit` : ''} FROM expenses AS e JOIN rooms AS r ON r.id = e.room_id
      WHERE e.room_id = ? AND e.id = ? AND EXISTS (${details.sql})
      LIMIT CASE changes() WHEN 0 THEN 1 ELSE 0 END`).bind(...(input ? scope.values : []), room, id, ...details.values),
  ])
  const current = results[1].results[0]
  // A matched, writable revision skipped by UPDATE has identical canonical fields.
  const unchanged = input && current?.can_edit && current.creator_id === actor && current.closed_at === null &&
    current.deleted_at === null && current.settlement_round_id === null && current.revision === expectedRevision &&
    current.description === input.description && current.amount === input.amount && current.payer_id === input.payerId &&
    JSON.stringify(JSON.parse(current.consumer_ids)) === JSON.stringify(input.consumerIds)
  return { changed: results[0].results[0] ?? (unchanged ? current : undefined), current }
}
