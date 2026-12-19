import { financialProtocol } from '../domain/financial-protocol'
import { calculateRoundBalances } from '../domain/settlement'
import { expenseView } from './expense-store'
import { authenticatedSession } from './session-auth'
import type { WorkerEnv } from './environment'
import { apiError, exactKeys, financialProtocolError, financialReply as reply, expectedGuestError, isRecord, readJson, requestGuard, validId } from './http-security'
import { readFinancialIntent } from './financial-intent'
import { isSessionLive, roomAccess } from './room-store'
import type { FinancialMembership, Session } from './room-store'
import * as settlements from './settlement-store'

type Route =
  | { action: 'rounds' | 'pending' | 'preview'; room: string; allow: string }
  | { action: 'detail'; room: string; id: string; allow: string }

export function settlementRoute(path: string): Route | undefined {
  const match = path.match(/^\/api\/rooms\/([^/]+)\/settlements(?:\/([^/]+))?$/)
  if (!match) return
  const [, room, suffix] = match
  if (!suffix) return { action: 'rounds', room, allow: 'GET, POST' }
  if (suffix === 'pending') return { action: 'pending', room, allow: 'GET' }
  if (suffix === 'preview') return { action: 'preview', room, allow: 'POST' }
  return { action: 'detail', room, id: suffix, allow: 'GET' }
}

function parseSelection(value: unknown) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 150) return
  const seen = new Set<string>()
  const selection: settlements.SelectionEntry[] = []
  for (const entry of value) {
    if (!isRecord(entry) || !exactKeys(entry, 'expenseId', 'expectedRevision')) return
    const { expenseId, expectedRevision } = entry
    if (!validId(expenseId) || seen.has(expenseId) || typeof expectedRevision !== 'number'
      || !Number.isSafeInteger(expectedRevision) || expectedRevision < 1) return
    seen.add(expenseId)
    selection.push({ expenseId, expectedRevision })
  }
  return selection.sort((a, b) => a.expenseId < b.expenseId ? -1 : 1)
}

async function prepareRound(
  request: Request, db: D1Database, room: string, session: Session, member: FinancialMembership, preview: boolean,
) {
  if (member.closed_at !== null) return apiError(409, 'room_closed')
  if (!preview && !member.is_organizer) return apiError(403, 'settlement_organizer_required')
  const intent = readFinancialIntent(request, member, financialProtocol)
  if (intent instanceof Response) return intent
  const parsed = await readJson(request, 32 * 1024)
  if (parsed instanceof Response) return parsed
  const data = parsed.value
  if (!isRecord(data)) return apiError(400, 'invalid_body')
  if (!preview && data.confirmed !== true) return apiError(400, 'confirmation_required')
  const acknowledged = !preview && data.confirmDeparted === true
  if (!exactKeys(data, 'selection', ...(preview ? [] : ['confirmed']), ...(acknowledged ? ['confirmDeparted'] : []))) {
    return apiError(400, 'invalid_body')
  }
  const selection = parseSelection(data.selection)
  if (!selection) return apiError(400, 'invalid_body')

  const { results: draft, departed } = await settlements.selectionExpenses(db, room, selection, session, intent)
  if (draft.length !== selection.length) {
    // The selection query also rechecks membership/roster intent. A concurrent
    // roster change can hide an otherwise valid selection after the first
    // authorization read; report that conflict instead of a missing expense.
    const current = await roomAccess(db, room, session).first<FinancialMembership>()
    if (current && (current.membership_version !== intent.actorVersion || current.roster_version !== intent.rosterVersion)) {
      return apiError(409, 'membership_changed')
    }
    return apiError(404, 'settlement_expense_not_found')
  }
  if (draft.some((expense, index) => expense.id !== selection[index].expenseId
    || expense.revision !== selection[index].expectedRevision || expense.deletedAt !== null || expense.settlementRoundId !== null)) {
    return apiError(409, 'settlement_selection_conflict')
  }
  const participantIds = [...new Set(draft.flatMap(({ payerId, consumerIds }) => [payerId, ...consumerIds]))]
  const balances = calculateRoundBalances(participantIds, draft)
  const departedNames = departed.filter(({ id }) => participantIds.includes(id)).map(({ display_name }) => display_name)
  if (preview) return reply({ selection, balances, ...(departedNames.length && { departedNames }) })
  if (departedNames.length && (!acknowledged || !request.headers.has('X-Roster-Version'))) {
    return apiError(409, 'departed_settlement_confirmation_required')
  }
  const round = await settlements.finalizeRound(db, room, session, member.participant_id, selection, balances, intent)
  if (round) return reply({ round: settlements.roundView(round) }, 201)
  return await isSessionLive(db, session) ? apiError(409, 'membership_changed') : apiError(401, 'session_required')
}

export async function handleSettlement(request: Request, url: URL, route: Route, env?: WorkerEnv) {
  const rejected = requestGuard(request, url, route.allow, env?.ALLOW_LOCAL_HTTP)
  if (rejected) return rejected
  if (!env?.DB) return apiError(503, 'identity_unavailable')
  try {
    const renew = request.method === 'POST' && route.action === 'rounds'
    const session = await authenticatedSession(request, url, env, { renew })
    if (!session) return apiError(401, 'session_required')
    const mismatch = expectedGuestError(request, session.guestId)
    if (mismatch) return mismatch
    const db = env.DB
    const { room } = route
    if (!validId(room)) return apiError(404, 'room_not_found')
    const protocolError = financialProtocolError(request)
    if (request.method === 'GET' && !protocolError && (route.action === 'rounds' || route.action === 'pending')) {
      if (route.action === 'pending') {
        const results = await settlements.pendingExpenses(db, room, session)
        return results ? reply({ expenses: results.map(expenseView) }) : apiError(404, 'room_not_found')
      }
      const results = await settlements.listRounds(db, room, session)
      return results ? reply({ rounds: results.map(settlements.roundView) }) : apiError(404, 'room_not_found')
    }
    const member = await roomAccess(db, room, session).first<FinancialMembership>()
    if (!member) return apiError(404, 'room_not_found')
    if (protocolError) return protocolError
    if (request.method === 'POST') return await prepareRound(request, db, room, session, member, route.action === 'preview')
    if (route.action === 'detail') {
      if (!validId(route.id)) return apiError(404, 'settlement_round_not_found')
      const detail = await settlements.roundDetail(db, room, route.id, session)
      if (!detail) return apiError(404, 'settlement_round_not_found')
      const { row, expenses } = detail
      return reply({
        round: settlements.roundView(row), selection: JSON.parse(row.selection),
        expenses: expenses.map(expenseView), balances: JSON.parse(row.balances),
        audit: { action: row.action, actorParticipantId: row.finalizer_participant_id, occurredAt: row.finalized_at },
      })
    }
    return apiError(404, 'settlement_round_not_found')
  } catch (error) {
    const message = error instanceof Error ? error.message : ''
    if (message.includes('room_not_found')) return apiError(404, 'room_not_found')
    if (message.includes('room_closed')) return apiError(409, 'room_closed')
    if (message.includes('beta_finalized')) return apiError(409, 'beta_finalized')
    if (message.includes('settlement_selection_conflict')) return apiError(409, 'settlement_selection_conflict')
    if (message.includes('settlement_actor_required')) return apiError(404, 'room_not_found')
    return apiError(500, 'settlement_operation_failed')
  }
}
