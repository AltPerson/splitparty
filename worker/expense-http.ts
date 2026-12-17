import { expenseCreateProtocol } from '../domain/financial-protocol'
import { retainedRoomProfileLimit } from '../domain/room-capacity'
import { expenseDescription, maxExpenseAmount } from '../domain/expense-input'
import { expenseAllocation, expenseObligations } from '../domain/settlement'
import { authenticatedSession, hashSecret, explicitReadActivity } from './guest-http'
import type { GuestEnv } from './guest-http'
import { apiError, exactKeys, financialProtocolError, financialReply as reply, expectedGuestError, isRecord, readJson, requestGuard, validId } from './http-security'
import { expenseImpactRoster, financialIntent, roomAccess } from './room-store'
import type { FinancialMembership, Membership, Session } from './room-store'
import * as expenses from './expense-store'
import { roomDetailsView } from './rooms/room-views'

const bodyLimit = 32 * 1024

type ExpenseRoute =
  | { action: 'expenses'; allow: string; room: string }
  | { action: 'expense'; allow: string; room: string; id: string }

export function expenseRoute(path: string): ExpenseRoute | undefined {
  const match = path.match(/^\/api\/rooms\/([^/]+)\/expenses(?:\/([^/]+))?$/)
  if (!match) return
  const [, room, id] = match
  return id
    ? { action: 'expense', allow: 'GET, PATCH, DELETE', room, id }
    : { action: 'expenses', allow: 'GET, POST', room }
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function expenseInput(data: Record<string, unknown>): expenses.ExpenseInput | undefined {
  const { description, amount, payerId, consumerIds } = data
  const title = expenseDescription(description)
  if (!title || !positiveInteger(amount) || amount > maxExpenseAmount || !validId(payerId)
    || !Array.isArray(consumerIds) || !consumerIds.length || !consumerIds.every(validId)
    || new Set(consumerIds).size !== consumerIds.length) return
  return { description: title, amount, payerId, consumerIds: [...consumerIds].sort() }
}

async function mutateExpense(request: Request, db: D1Database, route: ExpenseRoute, member: FinancialMembership, session: Session) {
  const { participant_id: actor } = member
  const version = route.action === 'expenses' ? expenseCreateProtocol : undefined
  if (version && !request.headers.has('X-Expected-Guest-Id')) return apiError(400, 'invalid_expected_guest')
  if (version && (!request.headers.has('X-Membership-Version') || !request.headers.has('X-Roster-Version'))) {
    return apiError(409, 'membership_changed')
  }
  const intent = financialIntent(request, member)
  if (intent instanceof Response) return intent
  const parsed = await readJson(request, bodyLimit)
  if (parsed instanceof Response) return parsed
  const data = parsed.value
  if (!isRecord(data)) return apiError(400, 'invalid_body')
  const { room } = route
  async function receipt(expense: ReturnType<typeof expenses.expenseRecoveryView>, status = 200) {
    if (request.headers.get('X-SplitParty-Overview') !== '1') return reply({ expense }, status, version)
    // The mutation has committed. Losing the subsequent read must never turn it into an uncertain write.
    try {
      const state = await expenses.activeExpenseSnapshot(db, room, session)
      if (state) return reply({ expense, overview: { ...state, details: roomDetailsView(state.details) } }, status, version)
    } catch { /* The client can retry the authorized read. */ }
    return reply({ expense, overview: null }, status, version)
  }
  const fields = ['description', 'amount', 'payerId', 'consumerIds']
  if (route.action === 'expenses') {
    const input = exactKeys(data, ...fields) && expenseInput(data)
    if (!input) return apiError(400, 'invalid_body')
    const id = request.headers.get('Idempotency-Key')
    if (!validId(id)) return apiError(400, 'invalid_operation_id')
    // expenseInput has already normalized the description and sorted distinct consumers.
    const hash = await hashSecret(JSON.stringify([input.description, input.amount, input.payerId, input.consumerIds]))
    const created = await expenses.createExpense(db, room, actor, input, session, intent, { id, hash })
    if (created) return receipt(expenses.expenseView(created), 201)
    const original = await expenses.recoverExpense(db, room, actor, id, session, intent)
    if (original) {
      if (original.operation_hash !== hash) return apiError(409, 'expense_operation_conflict')
      if (original.deleted_at !== null) return apiError(409, 'expense_deleted')
      return receipt(expenses.expenseView(original))
    }
    const current = await roomAccess(db, room, session).first<Membership>()
    if (!current) return apiError(404, 'room_not_found')
    return apiError(409, current.closed_at !== null ? 'room_closed' : 'membership_changed')
  }
  const expectedRevision = data.expectedRevision
  if (!positiveInteger(expectedRevision)) return apiError(400, 'invalid_body')
  let input: expenses.ExpenseInput | undefined
  const { impactDigest: confirmed } = data
  if (confirmed !== undefined && (typeof confirmed !== 'string' || !/^[a-f0-9]{64}$/.test(confirmed))) return apiError(400, 'invalid_body')
  const keys = ['expectedRevision', ...(confirmed ? ['impactDigest'] : [])]
  if (request.method === 'PATCH') {
    input = expenseInput(data)
    if (!input || !exactKeys(data, ...keys, ...fields)) return apiError(400, 'invalid_body')
  } else if (!exactKeys(data, ...keys)) {
    return apiError(400, 'invalid_body')
  }
  const { results: roster } = await expenseImpactRoster(db, room, session)
  if (!roster.length) return apiError(404, 'room_not_found')
  if (roster[0].roster_version !== intent.rosterVersion) return apiError(409, 'membership_changed')
  const hasFormer = roster[0].profile_id !== null
  const before = (hasFormer || confirmed) ? await expenses.readExpense(db, room, route.id, session) : null
  if (before && before.creator_id !== actor) return apiError(403, 'expense_creator_required')
  const snapshot = before && expenses.expenseView(before)
  const impact = []
  if (hasFormer && snapshot && snapshot.revision === expectedRevision && snapshot.deletedAt === null && snapshot.settlementRoundId === null) {
    const oldAllocation = expenseAllocation(snapshot)
    const updatedExpense = input && { ...input, allocationPolicy: snapshot.allocationPolicy }
    const newAllocation = updatedExpense && expenseAllocation(updatedExpense)
    const oldTransfers = expenseObligations(snapshot)
    const newTransfers = updatedExpense ? expenseObligations(updatedExpense) : []
    for (const profile of roster) {
      const id = profile.profile_id
      if (id === null) continue
      const oldShare = oldAllocation.shares.find(({ participantId }) => participantId === id)?.amount
      const newShare = newAllocation ? newAllocation.shares.find(({ participantId }) => participantId === id)?.amount : undefined
      const wasPayer = snapshot.payerId === id
      const isPayer = input?.payerId === id
      if ((isPayer && !wasPayer) || (newShare !== undefined && oldShare === undefined)) {
        return apiError(400, 'invalid_participants')
      }
      const oldCost = wasPayer ? oldAllocation.payerNetCost : oldShare
      const newCost = isPayer && newAllocation ? newAllocation.payerNetCost : newShare
      const oldReceivable = wasPayer ? snapshot.amount - oldAllocation.payerNetCost : 0
      const newReceivable = isPayer && input && newAllocation ? input.amount - newAllocation.payerNetCost : 0
      const related = ({ fromParticipantId, toParticipantId }: (typeof oldTransfers)[number]) => fromParticipantId === id || toParticipantId === id
      const beforePairs = oldTransfers.filter(related)
      const afterPairs = newTransfers.filter(related)
      if (wasPayer !== isPayer || (oldShare ?? 0) !== (newShare ?? 0) || (oldCost ?? 0) !== (newCost ?? 0) ||
        JSON.stringify(beforePairs) !== JSON.stringify(afterPairs)) {
        impact.push({ participantId: id, displayName: profile.display_name, before: oldCost ?? 0, after: newCost ?? 0,
          receivingBefore: oldReceivable, receivingAfter: newReceivable, payerBefore: snapshot.payerId, payerAfter: input?.payerId ?? null,
          beforePairs, afterPairs })
      }
    }
  }
  if (impact.length) {
    const impactDigest = await hashSecret(JSON.stringify([session.hash, room, actor, route.id, request.method,
      expectedRevision, intent, input ?? null, impact]))
    if (confirmed !== impactDigest) {
      return reply({ error: { code: 'departed_expense_impact', impact, rosterVersion: intent.rosterVersion, impactDigest } }, 409)
    }
  } else if (confirmed && snapshot?.revision === expectedRevision && snapshot.deletedAt === null && snapshot.settlementRoundId === null) {
    return apiError(409, 'membership_changed')
  }
  const { changed, current } = await expenses.changeExpense(db, room, route.id, actor, expectedRevision, session, intent, input)
  if (changed) return receipt(expenses.expenseRecoveryView(changed))
  if (!current) return apiError(404, 'expense_not_found')
  if (current.creator_id !== actor) return apiError(403, 'expense_creator_required')
  if (current.closed_at !== null) return apiError(409, 'room_closed')
  if (current.deleted_at !== null) return apiError(409, 'expense_deleted')
  if (current.settlement_round_id !== null) return apiError(409, 'expense_finalized')
  return apiError(409, current.revision === expectedRevision ? 'membership_changed' : 'stale_expense_revision')
}

export async function handleExpense(request: Request, url: URL, route: ExpenseRoute, env?: GuestEnv) {
  const rejected = requestGuard(request, url, route.allow, env?.ALLOW_LOCAL_HTTP)
  if (rejected) return rejected
  if (!env?.DB) return apiError(503, 'identity_unavailable')

  try {
    const renew = request.method !== 'GET' || explicitReadActivity(request, url)
    const session = await authenticatedSession(request, url, env, renew)
    if (!session) return apiError(401, 'session_required')
    const mismatch = expectedGuestError(request, session.guestId)
    if (mismatch) return mismatch
    const db = env.DB
    if (!validId(route.room)) return apiError(404, 'room_not_found')
    const protocol = financialProtocolError(request, request.method === 'POST' ? expenseCreateProtocol : undefined)
    if (request.method === 'GET' && route.action === 'expenses' && !protocol) {
      if (url.searchParams.get('include') === 'active') {
        const personal = url.searchParams.get('personal')
        if ((personal !== null && personal !== '1') || (!personal && url.searchParams.has('knownCalculation'))) return apiError(400,'invalid_body')
        const personalHint = personal === '1' ? url.searchParams.get('knownCalculation') : undefined
        const since = url.searchParams.get('since')
        if (since !== null) {
          if (!/^\d{1,16}$/.test(since) || !Number.isSafeInteger(Number(since)) ||
            url.searchParams.has('pairedHistory') || url.searchParams.has('knownFinalized')) return apiError(400, 'invalid_body')
          const flags = url.searchParams.get('free')
          if (flags !== null && (flags.length > retainedRoomProfileLimit || !/^[01]+$/.test(flags))) return apiError(400, 'invalid_body')
          const change = await expenses.readExpenseChange(db, route.room, session, Number(since), flags ?? undefined, personalHint)
          if (change) return reply(change)
        }
        const known = url.searchParams.get('knownFinalized')
        if (known !== null && !/^\d{1,3}$/.test(known)) return apiError(400, 'invalid_body')
        const result = await expenses.activeExpenseSnapshot(db, route.room, session, known === null ? undefined : Number(known), url.searchParams.get('pairedHistory') === '1', personalHint)
        return result ? reply({ ...result, details: roomDetailsView(result.details) }) : apiError(404, 'room_not_found')
      }
      if (url.searchParams.get('include') === 'room') {
        const synced = await expenses.readExpenseSync(db, route.room, session)
        return synced.details.length
          ? reply({ details: roomDetailsView(synced.details), expenses: synced.expenses.map(expenses.expenseView) })
          : apiError(404, 'room_not_found')
      }
      const results = await expenses.listExpenses(db, route.room, session)
      return results ? reply({ expenses: results.map(expenses.expenseView) }) : apiError(404, 'room_not_found')
    }
    const member = await roomAccess(db, route.room, session).first<FinancialMembership>()
    if (!member) return apiError(404, 'room_not_found')
    if (protocol) return protocol
    if (route.action === 'expense' && !validId(route.id)) return apiError(404, 'expense_not_found')
    if (request.method !== 'GET') {
      if (member.closed_at !== null && request.method !== 'POST') return apiError(409, 'room_closed')
      return await mutateExpense(request, db, route, member, session)
    }
    if (route.action !== 'expense') return apiError(404, 'expense_not_found')
    const expense = await expenses.readExpense(db, route.room, route.id, session)
    return expense ? reply({ expense: expenses.expenseRecoveryView(expense) }) : apiError(404, 'expense_not_found')
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.includes('room_not_found')) return apiError(404, 'room_not_found')
    if (message.includes('expense_limit_reached')) return apiError(409, 'expense_limit_reached')
    for (const code of ['beta_add_limit', 'beta_edit_limit', 'beta_finalized']) {
      if (message.includes(code)) return apiError(409, code)
    }
    if (message.includes('invalid_expense_references')) return apiError(400, 'invalid_participants')
    return apiError(500, 'expense_operation_failed')
  }
}
