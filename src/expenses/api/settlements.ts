import { calculateRoundBalances, type Expense, type ParticipantBalance } from '../../../domain/settlement'
import { displayName, isId, record, request, timestamp } from '../../transport/api'
import type { RoomIntent, SettlementDetail, SettlementPreview, SettlementRound, SettlementSelection } from '../../transport/api'
import { checkAndRememberPolicies, roomExpenses } from './expenses'

function settlementSelection(value: unknown): value is SettlementSelection[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 150 && value.every((entry: unknown) =>
    record(entry) && isId(entry.expenseId) && timestamp(entry.expectedRevision) && entry.expectedRevision > 0) &&
    new Set(value.map(({ expenseId }) => expenseId)).size === value.length
}

export function sameSettlementSelection(first: readonly SettlementSelection[], second: readonly SettlementSelection[]) {
  const revisions = new Map(first.map(({ expenseId, expectedRevision }) => [expenseId, expectedRevision]))
  return first.length === second.length && second.every(({ expenseId, expectedRevision }) => revisions.get(expenseId) === expectedRevision)
}

function balances(value: unknown): value is ParticipantBalance[] {
  return Array.isArray(value) && value.length > 0 && value.every((item: unknown) =>
    record(item) && isId(item.participantId) && Number.isSafeInteger(item.balance)) &&
    new Set(value.map(({ participantId }) => participantId)).size === value.length &&
    value.reduce((sum, { balance }) => sum + BigInt(balance), 0n) === 0n
}

export function matchesExpenseBalances(expenses: readonly Expense[], received: readonly ParticipantBalance[]) {
  const participants = [...new Set(expenses.flatMap(({ payerId, consumerIds }) => [payerId, ...consumerIds]))]
  const expected = calculateRoundBalances(participants, expenses)
  const byId = new Map(received.map(({ participantId, balance }) => [participantId, balance]))
  return expected.length === received.length && expected.every(({ participantId, balance }) => byId.get(participantId) === balance)
}

function settlementRound(value: unknown, roomId: string): value is SettlementRound {
  return record(value) && isId(value.id) && isId(value.roomId) && value.roomId === roomId &&
    timestamp(value.sequence) && value.sequence > 0 && isId(value.finalizedByParticipantId) && timestamp(value.finalizedAt) &&
    timestamp(value.expenseCount) && value.expenseCount > 0 && value.expenseCount <= 150
}

export function completeHistoryPair(rounds: unknown, finalized: unknown, roomId: string, count: number): boolean {
  if (!Array.isArray(rounds) || rounds.length > count || !rounds.every(round => settlementRound(round, roomId)) ||
      !roomExpenses(finalized, roomId) || finalized.length !== count || !checkAndRememberPolicies(finalized)) return false
  const sizes = new Map<string, number>()
  for (const item of finalized) {
    if (item.deletedAt !== null || item.settlementRoundId === null) return false
    sizes.set(item.settlementRoundId, (sizes.get(item.settlementRoundId) ?? 0) + 1)
  }
  return sizes.size === rounds.length && new Set(rounds.map(round => round.id)).size === rounds.length &&
    rounds.every((round, index) => sizes.get(round.id) === round.expenseCount && (!index || rounds[index-1].sequence < round.sequence))
}

function settlementDetail(value: unknown, roomId: string, id: string): value is SettlementDetail {
  if (!record(value) || !settlementRound(value.round, roomId) || value.round.id !== id ||
    !settlementSelection(value.selection) || !balances(value.balances) || !roomExpenses(value.expenses, roomId) ||
    !record(value.audit) || value.audit.action !== 'round_finalized' ||
    value.audit.actorParticipantId !== value.round.finalizedByParticipantId || value.audit.occurredAt !== value.round.finalizedAt ||
    value.round.expenseCount !== value.expenses.length ||
    value.expenses.some(({ settlementRoundId, deletedAt }) => settlementRoundId !== id || deletedAt !== null) ||
    !sameSettlementSelection(value.selection, value.expenses.map(({ id, revision }) => ({ expenseId: id, expectedRevision: revision })))) return false
  return matchesExpenseBalances(value.expenses, value.balances) && checkAndRememberPolicies(value.expenses)
}

const settlementsPath = (roomId: string) => `/api/rooms/${encodeURIComponent(roomId)}/settlements` as const

type SettlementRequest = {
  guest: string
  roomId: string
  selection: readonly SettlementSelection[]
  intent?: RoomIntent
}

export function previewSettlement({ guest, roomId, selection, signal, intent }: SettlementRequest & { signal?: AbortSignal }) {
  return request(`${settlementsPath(roomId)}/preview`, (value): value is SettlementPreview =>
    record(value) && settlementSelection(value.selection) && sameSettlementSelection(selection, value.selection) &&
    balances(value.balances) && (value.departedNames === undefined ||
      Array.isArray(value.departedNames) && value.departedNames.every(displayName)),
  { guest, signal, intent, method: 'POST', body: { selection } })
}

export function finalizeSettlement({ guest, roomId, selection, participantId, intent, confirmDeparted }:
  SettlementRequest & { participantId: string; confirmDeparted?: true }) {
  return request(settlementsPath(roomId), (value): value is { round: SettlementRound } =>
    record(value) && settlementRound(value.round, roomId) && value.round.expenseCount === selection.length &&
    value.round.finalizedByParticipantId === participantId,
  { guest, intent, method: 'POST', body: { selection, confirmed: true, confirmDeparted } })
}

export function readSettlementRound({ guest, roomId, roundId, signal }: {
  guest: string; roomId: string; roundId: string; signal?: AbortSignal
}) {
  return request(`${settlementsPath(roomId)}/${encodeURIComponent(roundId)}`, (value): value is SettlementDetail =>
    settlementDetail(value, roomId, roundId), { guest, signal })
}
