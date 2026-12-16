import { expenseDescription, maxExpenseAmount } from '../domain/expense-input'
import { calculationCacheKey, expenseCreateProtocol, financialProtocol, financialProtocolHeader, isFinancialPath } from '../domain/financial-protocol'
import { normalizeRoomCode } from '../domain/room-codes'
import { participantName, roomLabel } from '../domain/room-names'
import { expenseAdditionLimit, expenseEditLimit, occupiedExpenseLimit, retainedRoomProfileLimit } from '../domain/room-capacity'
import { invitationPageSize, profileInvitationPrefix } from '../domain/invitation-preview'
import type { InvitationPage } from '../domain/invitation-preview'
import { accessPath, accessStates, isAccessPurpose, isAccessReceiver } from '../domain/profile-access'
import type { AccessPurpose, AccessReceiver, AccessState } from '../domain/profile-access'
import { calculateRoundBalances, isAllocationPolicy, newAllocationPolicy } from '../domain/settlement'
import type { AllocationPolicy, Expense, ParticipantBalance, Transfer } from '../domain/settlement'
import { defaultRoomCurrency, isRoomCurrency } from '../domain/room-currency'
import type { RoomCurrency } from '../domain/room-currency'

const idPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const invitationTokenPattern = /^[A-Za-z0-9_-]{43}$/

export interface Membership {
  id: string
  name: string
  currency?: RoomCurrency
  createdAt: number
  closedAt: number | null
  participantId: string
  isOrganizer: boolean
  membershipVersion?: number
  rosterVersion?: number
  nameRevision?: number
  canDelete?: boolean
  firstUsedAt?: number | null
}

export interface ListedMembership extends Membership {
  finalized?: true
  participantCount: number
  participantPreview: string[]
}

interface Profile { id: string; displayName: string }
export interface RoomDetails { finalizedCount?: number; hasPending?: boolean; room: Membership; participants: (Profile & { claimed: boolean
  membershipState?: 'active' | 'left' | 'kicked'; membershipVersion?: number
  returnGranted?: boolean; canRevokeReturn?: boolean; canRemove?: boolean
})[] }
type ExpenseUsage = { additions: number; edits: number }
export type RoomOverview = RoomDetails & { syncRevision?: number; pending: RoomExpense[]; finalizedCount: number; expenseUsage?: ExpenseUsage; expenseLoadError?: ApiError; history?: HistorySnapshot; personal?: Calculation }
export type RefreshOverview = (provided?: { snapshot: RoomOverview; previous: RoomOverview; readCount: number }, options?: { retry: false }) => Promise<RoomOverview>
type ActiveSnapshot = { syncRevision?: number; details: RoomDetails; expenses: RoomExpense[]; finalizedCount: number; expenseUsage?: ExpenseUsage }
export type HistorySnapshot = ActiveSnapshot & { guest: string; rounds: SettlementRound[]; finalized: RoomExpense[] }
export interface Invitation { invitationUrl: string; joinCode: string }
type PreviewRoom = { id: string; name: string }
export type ProfileInvitationPreview = {
  room: PreviewRoom
  finalized?: boolean
  profile: Profile
  claimedCount: number
  claimedDisplayNames: string[]
}
export interface InvitationPreview {
  finalized?: true
  activeMember?: boolean
  room: PreviewRoom
  participantCount: number
  retainedProfileCount?: number
  claimedCount: number
  claimedDisplayNames: string[]
  unclaimedParticipants: Profile[]
  rosterVersion?: number
  returning?: { displayName: string; membershipVersion: number; allowed: boolean; participantCount?: number; participantPreview?: string[]; finalized?: boolean }
}
type InvitationContinuation = Pick<InvitationPreview, 'room'> & InvitationPage & (
  | { group: 'claimed'; claimedDisplayNames: string[]; unclaimedParticipants?: never }
  | { group: 'unclaimed'; unclaimedParticipants: Profile[]; claimedDisplayNames?: never }
)
export type OfferedProfile = Profile & { rosterVersion?: number }
type NameConflict = { displayName: string; claimed: true } | (OfferedProfile & { claimed: false })
export type InvitationCredential = { token: string } | { code: string }
export type ReturnTarget = InvitationCredential | { roomId: string }
export type JoinIdentity = { participantId: string; rosterVersion?: number } | { displayName: string }
export type ExpenseFields = Omit<Expense, 'allocationPolicy'> & { description: string }
export type RoomExpense = ExpenseFields & Expense & {
  id: string; roomId: string; createdByParticipantId: string; revision: number
  createdAt: number; updatedAt: number; deletedAt: number | null; settlementRoundId: string | null
}
export type ExpenseTombstone = Pick<RoomExpense, 'id' | 'roomId' | 'revision'> & { deletedAt: number }
export type RoomCreationAvailability = { available: boolean; resetAt: number; limit?: number; remaining?: number }
type RoomAllowance = { limit: 1 } & ({ remaining: 0; resetAt: number } | { remaining: 1; resetAt: null })
export type SettlementSelection = { expenseId: string; expectedRevision: number }
export type SettlementRound = {
  id: string; roomId: string; sequence: number; finalizedByParticipantId: string; finalizedAt: number; expenseCount: number
}
type SettlementPreview = { selection: SettlementSelection[]; balances: ParticipantBalance[]; departedNames?: string[] }
export type SettlementDetail = SettlementPreview & {
  round: SettlementRound; expenses: RoomExpense[]
  audit: { action: 'round_finalized'; actorParticipantId: string; occurredAt: number }
}
export type DepartedImpact = { participantId: string; displayName: string; before: number; after: number
  receivingBefore: number; receivingAfter: number; payerBefore: string; payerAfter: string | null
  beforePairs: Transfer[]; afterPairs: Transfer[] }
export type PairContribution = { id: string; description: string; allocationPolicy: AllocationPolicy
  direction: 'outgoing' | 'incoming'; amount: number }
export type CalculationPair = { peer: {id:string;name:string}; outgoing:number; incoming:number; contributions:PairContribution[] }
export type Calculation = {room: PreviewRoom & {closedAt:number|null; currency?: RoomCurrency}; participantId:string; revision:number; rosterVersion?:number;
  pendingInvolvement:boolean; hasFinalized:boolean; pairs:CalculationPair[]}
export type RoomIntent = Pick<Membership, 'membershipVersion' | 'rosterVersion'>
export type MembershipCommand = { action: 'leave'; actorVersion: number; rosterVersion: number }
  | { action: 'kick' | 'grant' | 'revoke'; actorVersion: number; rosterVersion: number; subjectId: string; subjectVersion: number }

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, readonly retryAt?: number, readonly nameConflict?: NameConflict,
    readonly impact?: { entries: DepartedImpact[]; rosterVersion: number; digest: string }) {
    super(code)
    this.name = 'ApiError'
  }
}

// Room reads share a server cooldown even when their Query cache is patched,
// reset, or replaced by an older in-flight success. Never defer activity-bearing
// requests here: a blocked read rejects now and later automatic reads stay passive.
const roomReadLimits = new Map<string, ApiError>()
const roomReadScope = (guest: string, room: string) => JSON.stringify([guest, room])

function pendingRoomReadLimit(scope: string) {
  const now = Date.now()
  for (const [key, failure] of roomReadLimits) {
    if ((failure.retryAt ?? 0) <= now) roomReadLimits.delete(key)
  }
  return roomReadLimits.get(scope)
}

export function roomReadRetryAt(guest: string, room: string) {
  return pendingRoomReadLimit(roomReadScope(guest, room))?.retryAt
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, ...keys: string[]) {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}

export function isId(value: unknown): value is string {
  return typeof value === 'string' && idPattern.test(value)
}

function timestamp(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function membership(value: unknown): value is Membership {
  return record(value) && isId(value.id) && typeof value.name === 'string' && timestamp(value.createdAt)
    && (value.currency === undefined || isRoomCurrency(value.currency))
    && (value.closedAt === null || timestamp(value.closedAt)) && isId(value.participantId) && typeof value.isOrganizer === 'boolean'
    && [value.membershipVersion, value.rosterVersion, value.nameRevision].every((item) => item === undefined || timestamp(item))
    && (value.canDelete === undefined || typeof value.canDelete === 'boolean')
    && (value.firstUsedAt == null || timestamp(value.firstUsedAt))
}

function profile(value: unknown): value is Profile {
  return record(value) && isId(value.id) && typeof value.displayName === 'string'
}

function credentialUrl(value: unknown, path: '/join' | '/recover' | '/connect') {
  const url = typeof value === 'string' ? URL.parse(value) : null
  return !!url && url.origin === location.origin && url.pathname === path && !url.search
    && invitationTokenPattern.test(url.hash.slice(1)) && !url.username && !url.password
}

function invitation(value: unknown): value is Invitation {
  return record(value) && Boolean(normalizeRoomCode(value.joinCode)) && credentialUrl(value.invitationUrl, '/join')
}

export function localizedInvitationUrl(value: string, language: ApiMessageLanguage, origin = location.origin) {
  const url = URL.parse(value)
  if (!url || url.origin !== origin || url.pathname !== '/join' || url.username || url.password ||
    [...url.searchParams.keys()].some((key) => key !== 'lang')) return value

  const fragment = url.hash.slice(1)
  const token = fragment.startsWith(profileInvitationPrefix) ? fragment.slice(profileInvitationPrefix.length) : fragment
  if (!invitationTokenPattern.test(token)) return value

  url.searchParams.set('lang', language)
  return url.href
}

function retryAt(header: string | null) {
  if (!header) return undefined
  const time = /^\d+$/.test(header) ? Date.now() + Number(header) * 1000 : Date.parse(header)
  return Number.isFinite(time) ? time : undefined
}

export async function request<T>(
  path: `/api/${string}`,
  accepts: (data: unknown) => data is T,
  { signal, method = 'GET', body, guest, credentialId, operationId, timeoutMs = 15_000, intent, includeOverview, includeMembership, activity }: {
    signal?: AbortSignal; method?: 'GET' | 'POST' | 'PATCH' | 'DELETE'; body?: object; guest?: string
    credentialId?: string
    operationId?: string
    timeoutMs?: number
    includeOverview?: boolean
    includeMembership?: boolean
    activity?: boolean
    intent?: RoomIntent
  } = {},
): Promise<T> {
  signal?.throwIfAborted()
  const room = method === 'GET' && guest !== undefined
    ? path.match(/^\/api\/rooms\/([^/?]+)(?=[/?]|$)/)?.[1] : undefined
  const readScope = room && isId(room) && guest !== undefined ? roomReadScope(guest, room) : undefined
  const held = readScope && pendingRoomReadLimit(readScope)
  if (held) throw held
  const financial = isFinancialPath(path)
  const protocol = operationId === undefined ? financialProtocol : expenseCreateProtocol
  const timeout = AbortSignal.timeout(timeoutMs)
  let response: Response
  let data: unknown
  try {
    response = await fetch(path, {
      method, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: {
        Accept: 'application/json',
        ...(activity && { 'X-Session-Activity': 'explicit' }),
        ...(includeOverview && { 'X-SplitParty-Overview': '1' }),
        ...(includeMembership && { 'X-SplitParty-Membership': '1', 'X-SplitParty-Room-Summary': '1' }),
        ...(financial && { [financialProtocolHeader]: protocol }),
        ...(operationId !== undefined && { 'Idempotency-Key': operationId }),
        ...(body && { 'Content-Type': 'application/json' }),
        ...(guest !== undefined && { 'X-Expected-Guest-Id': guest }),
        ...(credentialId !== undefined && { 'X-Profile-Access-Credential-Id': credentialId }),
        ...(intent?.membershipVersion !== undefined && { 'X-Membership-Version': String(intent.membershipVersion) }),
        ...(intent?.rosterVersion !== undefined && { 'X-Roster-Version': String(intent.rosterVersion) }),
      },
      body: body && JSON.stringify(body),
    })
    const json = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() === 'application/json'
    if (response.status !== 204 && json) {
      try { data = await response.json() }
      catch (error) { if (!(error instanceof SyntaxError)) throw error }
    }
  } catch (error) {
    if (signal?.aborted) throw error
    throw new ApiError(0, 'network_failure')
  }
  if (!response.ok) {
    const error = record(data) && record(data.error) ? data.error : undefined
    const code = typeof error?.code === 'string' ? error.code : 'http_error'
    const conflict = response.status === 409 && path === '/api/invitations/join' && code === 'name_taken' &&
      body && 'displayName' in body && validNameConflict(error?.profile, body.displayName) ? error?.profile : undefined
    const impact = code === 'departed_expense_impact' && timestamp(error?.rosterVersion) &&
      typeof error?.impactDigest === 'string' && /^[a-f0-9]{64}$/.test(error.impactDigest) &&
      Array.isArray(error?.impact) && error.impact.length > 0 && error.impact.every((item: unknown): item is DepartedImpact =>
        record(item) && isId(item.participantId) && typeof item.displayName === 'string' && isId(item.payerBefore) &&
        (item.payerAfter === null || isId(item.payerAfter)) &&
        [item.before, item.after, item.receivingBefore, item.receivingAfter].every(timestamp) &&
        [item.beforePairs, item.afterPairs].every((list) => Array.isArray(list) && list.every(transfer)))
      ? { entries: error.impact, rosterVersion: error.rosterVersion, digest: error.impactDigest } : undefined
    const deadline = retryAt(response.headers.get('Retry-After')) ??
      (readScope && response.status === 429 ? Date.now() + 60_000 : undefined)
    const failure = new ApiError(response.status, code, deadline, conflict, impact)
    if (readScope && response.status === 429) {
      const previous = pendingRoomReadLimit(readScope)
      if (previous && (previous.retryAt ?? 0) > (deadline ?? 0)) throw previous
      if (deadline !== undefined && deadline > Date.now()) roomReadLimits.set(readScope, failure)
    }
    throw failure
  }
  if (financial && response.headers.get(financialProtocolHeader) !== protocol) {
    throw new ApiError(response.status, 'invalid_financial_protocol')
  }
  if (operationId !== undefined && response.status !== 200 && response.status !== 201) throw new ApiError(response.status, 'invalid_response')
  if (!accepts(data)) throw new ApiError(response.status, 'invalid_response')
  return data
}

const session = (value: unknown): value is { guestId: string } => record(value) && isId(value.guestId)
const listedMembership = (value: unknown): value is ListedMembership =>
  record(value) && (value.finalized === undefined || value.finalized === true) && timestamp(value.participantCount) && value.participantCount > 0 && Array.isArray(value.participantPreview)
  && value.participantPreview.length === Math.min(3, value.participantCount)
  && value.participantPreview.every((name: unknown) => typeof name === 'string' && name.length > 0)
  && membership(value)
const memberships = (value: unknown): value is { rooms: ListedMembership[] } =>
  record(value) && Array.isArray(value.rooms) && value.rooms.every(listedMembership)
const validRoomViewer = ({ room, participants }: RoomDetails) =>
  participants.some(({ id, claimed }) => id === room.participantId && claimed)

const details = (value: unknown): value is RoomDetails =>
  record(value) && membership(value.room) && (value.finalizedCount === undefined || timestamp(value.finalizedCount))
  && (value.hasPending === undefined || typeof value.hasPending === 'boolean') && Array.isArray(value.participants)
  && value.participants.every((item: unknown) => record(item) && typeof item.claimed === 'boolean'
    && (item.membershipState === undefined || item.membershipState === 'active' ||
      item.claimed && (item.membershipState === 'left' || item.membershipState === 'kicked'))
    && (item.membershipVersion === undefined || timestamp(item.membershipVersion))
    && [item.returnGranted, item.canRevokeReturn, item.canRemove].every((flag) => flag === undefined || typeof flag === 'boolean')
    && profile(item))
const created = (value: unknown): value is { room: Membership } & Invitation =>
  record(value) && membership(value.room) && invitation(value)
function displayName(value: unknown): value is string {
  return typeof value === 'string' && roomLabel(value) === value
}
function validNameConflict(value: unknown, submitted: unknown): value is NameConflict {
  return record(value) && displayName(value.displayName) &&
    participantName(value.displayName)?.normalized === participantName(submitted)?.normalized &&
    (value.claimed === true && exactKeys(value, 'displayName', 'claimed') ||
      value.claimed === false && isId(value.id) && (exactKeys(value, 'displayName', 'claimed', 'id') ||
        exactKeys(value, 'displayName', 'claimed', 'id', 'rosterVersion') && timestamp(value.rosterVersion)))
}
function previewHeader(value: unknown): value is Record<string, unknown> & Pick<InvitationPreview, 'room' | 'participantCount' | 'claimedCount'> {
  return record(value) && record(value.room) && exactKeys(value.room, 'id', 'name') && isId(value.room.id) &&
    displayName(value.room.name) && timestamp(value.participantCount) && timestamp(value.claimedCount) &&
    value.claimedCount <= value.participantCount
}
const freeProfile = (value: unknown): value is Profile =>
  record(value) && exactKeys(value, 'id', 'displayName') && isId(value.id) && displayName(value.displayName)
function uniquePreviewNames(claimed: string[], unclaimed: Profile[]) {
  const names = [...claimed, ...unclaimed.map(({ displayName }) => displayName)]
  return new Set(names.map((name) => participantName(name)?.normalized)).size === names.length &&
    new Set(unclaimed.map(({ id }) => id)).size === unclaimed.length
}
function preview(value: unknown): value is InvitationPreview {
  return previewHeader(value) && (value.finalized === undefined || value.finalized === true) && (value.retainedProfileCount === undefined ||
    timestamp(value.retainedProfileCount) && value.retainedProfileCount >= value.participantCount) &&
    (value.rosterVersion === undefined || timestamp(value.rosterVersion)) &&
    (value.activeMember === undefined || typeof value.activeMember === 'boolean') &&
    exactKeys(value, 'room', 'participantCount', 'claimedCount', 'claimedDisplayNames', 'unclaimedParticipants',
      ...(value.finalized ? ['finalized'] : []),
      ...(value.activeMember === undefined ? [] : ['activeMember']),
      ...(value.retainedProfileCount === undefined ? [] : ['retainedProfileCount']),
      ...(value.rosterVersion === undefined ? [] : ['rosterVersion'])) &&
    Array.isArray(value.claimedDisplayNames) && value.claimedDisplayNames.length === Math.min(invitationPageSize, value.claimedCount) &&
    value.claimedDisplayNames.every(displayName) && Array.isArray(value.unclaimedParticipants) &&
    value.unclaimedParticipants.length === Math.min(invitationPageSize, value.participantCount - value.claimedCount) &&
    value.unclaimedParticipants.every(freeProfile) && uniquePreviewNames(value.claimedDisplayNames, value.unclaimedParticipants)
}
function optionalParticipantPreview(count: unknown, names: unknown): boolean {
  return names === undefined || (timestamp(count) && Array.isArray(names) &&
    names.length === Math.min(count, 3) && names.every(displayName))
}

function returnPreview(value: unknown): value is Pick<InvitationPreview, 'room' | 'returning' | 'rosterVersion'> {
  return record(value) && exactKeys(value, 'room', 'returning', 'rosterVersion') &&
    record(value.room) && exactKeys(value.room, 'id', 'name') && isId(value.room.id) && displayName(value.room.name) &&
    timestamp(value.rosterVersion) && record(value.returning) && exactKeys(value.returning, 'displayName', 'membershipVersion', 'allowed',
      ...(value.returning.participantCount === undefined ? [] : ['participantCount']),
      ...(value.returning.participantPreview === undefined ? [] : ['participantPreview']),
      ...(value.returning.finalized === undefined ? [] : ['finalized'])) &&
    displayName(value.returning.displayName) && timestamp(value.returning.membershipVersion) && typeof value.returning.allowed === 'boolean' &&
    (value.returning.participantCount === undefined || timestamp(value.returning.participantCount)) &&
    optionalParticipantPreview(value.returning.participantCount, value.returning.participantPreview) &&
    (value.returning.finalized === undefined || typeof value.returning.finalized === 'boolean')
}
function continuation(value: unknown, page: InvitationPage, room: PreviewRoom): value is InvitationContinuation {
  if (!previewHeader(value) || value.room.id !== room.id || value.room.name !== room.name || value.group !== page.group ||
    value.offset !== page.offset || value.claimedCount !== page.claimedCount || value.participantCount !== page.participantCount ||
    value.rosterVersion !== page.rosterVersion) return false
  const claimed = page.group === 'claimed'
  const field = claimed ? 'claimedDisplayNames' : 'unclaimedParticipants'
  const count = claimed ? page.claimedCount : page.participantCount - page.claimedCount
  const entries = value[field]
  return page.offset > 0 && page.offset % invitationPageSize === 0 && page.offset < count &&
    exactKeys(value, 'room', 'participantCount', 'claimedCount', 'offset', 'group', field,
      ...(page.rosterVersion === undefined ? [] : ['rosterVersion'])) &&
    Array.isArray(entries) && entries.length === Math.min(invitationPageSize, count - page.offset) &&
    (claimed ? entries.every(displayName) && uniquePreviewNames(entries, []) :
      entries.every(freeProfile) && uniquePreviewNames([], entries))
}
export function appendInvitationPage(current: InvitationPreview, page: InvitationContinuation): InvitationPreview {
  const { room, participantCount, claimedCount, rosterVersion } = current
  const offset = page.group === 'claimed' ? current.claimedDisplayNames.length : current.unclaimedParticipants.length
  if (!continuation(page, { group: page.group, offset, participantCount, claimedCount, rosterVersion }, room)) {
    throw new ApiError(200, 'invalid_response')
  }
  const claimedDisplayNames = [...current.claimedDisplayNames, ...(page.claimedDisplayNames ?? [])]
  const unclaimedParticipants = [...current.unclaimedParticipants, ...(page.unclaimedParticipants ?? [])]
  if (!uniquePreviewNames(claimedDisplayNames, unclaimedParticipants)) throw new ApiError(200, 'invalid_response')
  return { ...current, claimedDisplayNames, unclaimedParticipants }
}
const joined = (value: unknown): value is { roomId: string; participantId: string } =>
  record(value) && isId(value.roomId) && isId(value.participantId)
const unclaimed = (value: unknown): value is Profile & { claimed: false } =>
  profile(value) && 'claimed' in value && value.claimed === false
export type AccessCredential = { purpose: AccessPurpose; url: string; expiresAt: number; credentialId: string }
export type AccessOptions = { activeSessions: number; maxActiveSessions: number; retryAfter: Record<AccessPurpose, number> }
export type AccessPreview = { purpose: AccessPurpose; receiver: AccessReceiver }

const accessOptions = (value: unknown): value is AccessOptions =>
  record(value) && Object.keys(value).length === 3 && timestamp(value.activeSessions) && value.activeSessions > 0
    && timestamp(value.maxActiveSessions) && value.maxActiveSessions > 0 && record(value.retryAfter)
    && Object.keys(value.retryAfter).length === 2 && timestamp(value.retryAfter.connect) && timestamp(value.retryAfter.transfer)
const accessCredential = (value: unknown, purpose: AccessPurpose): value is AccessCredential =>
  record(value) && Object.keys(value).length === 4 && value.purpose === purpose
    && credentialUrl(value.url, accessPath(purpose)) && isId(value.credentialId)
    && timestamp(value.expiresAt) && value.expiresAt <= 8_640_000_000_000
const accessPreview = (value: unknown): value is AccessPreview =>
  record(value) && Object.keys(value).length === 2 && isAccessPurpose(value.purpose) && isAccessReceiver(value.receiver)
const accessReceipt = (value: unknown): value is { guestId: string; purpose: AccessPurpose } =>
  record(value) && Object.keys(value).length === 2 && isId(value.guestId) && isAccessPurpose(value.purpose)
const accessStatus = (value: unknown): value is { state: AccessState } =>
  record(value) && Object.keys(value).length === 1 && accessStates.some((state) => state === value.state)
const empty = (value: unknown): value is undefined => value === undefined

function roomExpense(value: unknown, roomId: string): value is RoomExpense {
  return record(value) && isId(value.id) && isId(value.roomId) && value.roomId === roomId &&
    typeof value.description === 'string' && expenseDescription(value.description) === value.description &&
    timestamp(value.amount) && value.amount > 0 && value.amount <= maxExpenseAmount &&
    isAllocationPolicy(value.allocationPolicy) &&
    isId(value.payerId) && isId(value.createdByParticipantId) &&
    Array.isArray(value.consumerIds) && value.consumerIds.length > 0 &&
    value.consumerIds.every(isId) && new Set(value.consumerIds).size === value.consumerIds.length &&
    timestamp(value.revision) && value.revision > 0 && timestamp(value.createdAt) &&
    timestamp(value.updatedAt) && value.updatedAt >= value.createdAt &&
    (value.deletedAt === null || timestamp(value.deletedAt)) &&
    (value.settlementRoundId === null || (isId(value.settlementRoundId) && value.deletedAt === null))
}

const expensesPath = (roomId: string) => `/api/rooms/${encodeURIComponent(roomId)}/expenses` as const
const expensePath = (roomId: string, id: string) => `${expensesPath(roomId)}/${encodeURIComponent(id)}` as const
const expenseResponse = (roomId: string, id?: string, policy?: AllocationPolicy) => (value: unknown): value is { expense: RoomExpense } =>
  record(value) && roomExpense(value.expense, roomId) && (id === undefined || value.expense.id === id) &&
  (policy === undefined || value.expense.allocationPolicy === policy) && consistentPolicies([value.expense])

const expenseTombstone = (roomId: string, id: string) =>
  (value: unknown): value is { expense: ExpenseTombstone } => record(value) && record(value.expense) &&
    exactKeys(value.expense, 'id', 'roomId', 'revision', 'deletedAt') && value.expense.id === id &&
    value.expense.roomId === roomId && timestamp(value.expense.revision) && value.expense.revision > 0 &&
    timestamp(value.expense.deletedAt)

const expenseRecoveryResponse = (roomId: string, id: string) =>
  (value: unknown): value is { expense: RoomExpense | ExpenseTombstone } =>
    expenseResponse(roomId, id)(value) || expenseTombstone(roomId, id)(value)

// IDs are database-wide and never reused. Retain only immutable policy facts across this tab's financial reads.
const knownPolicies = new Map<string, AllocationPolicy>()
function consistentPolicies(expenses: readonly RoomExpense[]) {
  if (expenses.some(({ id, allocationPolicy }) => knownPolicies.has(id) && knownPolicies.get(id) !== allocationPolicy)) return false
  for (const { id, allocationPolicy } of expenses) knownPolicies.set(id, allocationPolicy)
  return true
}

function activeSnapshot(value: unknown, roomId: string): value is ActiveSnapshot {
  return record(value) && details(value.details) && value.details.room.id === roomId && validRoomViewer(value.details)
    && (value.syncRevision === undefined || timestamp(value.syncRevision))
    && timestamp(value.finalizedCount) && roomExpenses(value.expenses,roomId)
    && value.expenses.every(item => item.deletedAt === null && item.settlementRoundId === null)
    && (value.expenseUsage === undefined || record(value.expenseUsage) &&
      timestamp(value.expenseUsage.additions) && timestamp(value.expenseUsage.edits) &&
      value.expenseUsage.additions >= value.finalizedCount + value.expenses.length)
    // Pre-beta rooms held up to 150 expenses. Today's quotas only constrain new writes.
    && value.finalizedCount + value.expenses.length <= 150 && consistentPolicies(value.expenses)
}

export function asOverview(snapshot: ActiveSnapshot): RoomOverview {
  return { ...snapshot.details, syncRevision: snapshot.syncRevision, pending: snapshot.expenses, finalizedCount: snapshot.finalizedCount, expenseUsage: snapshot.expenseUsage }
}

async function readRoomOverview(guest: string, roomId: string, signal?: AbortSignal, previous?: RoomOverview,
  includePersonal = false, activity = false, cachedPersonal = previous?.personal): Promise<RoomOverview> {
  const hint = includePersonal ? knownCalculation(cachedPersonal, roomId, previous?.room.participantId) : ''
  const path = `${expensesPath(roomId)}?include=active${includePersonal ? '&personal=1' + hint : ''}` as const
  const full = (value: unknown): value is ActiveSnapshot => activeSnapshot(value, roomId)
  const overview = (snapshot: ActiveSnapshot, payload: unknown): RoomOverview => {
    const data = asOverview(snapshot)
    if (!includePersonal) return data
    const personal = record(payload) && parseCalculation(payload.personal, roomId, data.room.participantId, hint ? cachedPersonal : undefined)
    if (!personal || personal.rosterVersion !== data.room.rosterVersion ||
        personal.room.name !== data.room.name || personal.room.closedAt !== data.room.closedAt ||
        (cachedPersonal && cachedPersonal.participantId === personal.participantId && personal.revision < cachedPersonal.revision)) {
      throw new ApiError(502, 'invalid_response')
    }
    return { ...data, personal }
  }
  if (previous?.room.id === roomId && previous.syncRevision !== undefined && !previous.expenseLoadError) {
    const base = previous.syncRevision
    const free = previous.participants.filter(profile => !profile.claimed)
    const flags = free.length > 0 && free.length <= retainedRoomProfileLimit && free.every(profile => typeof profile.canRemove === 'boolean')
      ? '&free=' + free.sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
        .map(profile => Number(profile.canRemove)).join('')
      : ''
    const value = await request(`${path}&since=${base}${flags}`, record, { guest, signal, activity })
    activity = false
    if (full(value)) return overview(value, value)
    if (value.baseRevision === base && value.viewer === previous.room.participantId &&
      value.membershipVersion === previous.room.membershipVersion) {
      let pending = previous.pending
      const change = value.change
      const next = value.syncRevision
      const unchanged = next === base && change === null
      const updated = next === base + 1 && record(change) && isId(change.id) &&
        expenseRecoveryResponse(roomId, change.id)({ expense: change })
      if (unchanged || updated) {
        if (updated) {
          const expense = change as RoomExpense | ExpenseTombstone
          pending = pending.filter(item => item.id !== expense.id)
          if (expense.deletedAt === null && 'description' in expense) {
            pending.push(expense)
            pending.sort((a,b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
          }
        }
        const snapshot = { details: { room: previous.room, participants: previous.participants }, expenses: pending,
          syncRevision: next, expenseUsage: value.expenseUsage, finalizedCount: previous.finalizedCount }
        if (full(snapshot)) return overview(snapshot, value)
      }
    }
  }
  const snapshot = await request(path, full, { guest, signal, activity })
  return overview(snapshot, snapshot)
}

async function expenseMutation<T>(path: `/api/${string}`, roomId: string, validate: (value: unknown) => value is { expense: T },
  options: {guest: string; method: 'POST' | 'PATCH' | 'DELETE'; intent?: RoomIntent; body: object; operationId?: string}, includeOverview: boolean): Promise<{ expense: T; overview?: RoomOverview | null }> {
  const receipt = await request(path, validate, { ...options, includeOverview })
  if (!('overview' in receipt)) return { expense: receipt.expense }
  return { ...receipt, overview: activeSnapshot(receipt.overview, roomId) ? asOverview(receipt.overview) : null }
}

function roomExpenses(value: unknown, roomId: string): value is RoomExpense[] {
  return Array.isArray(value) && value.length <= 150 && value.every((item) => roomExpense(item, roomId)) &&
    new Set(value.map(({ id }) => id)).size === value.length
}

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

function completeHistoryPair(rounds: unknown, finalized: unknown, roomId: string, count: number): boolean {
  if (!Array.isArray(rounds) || rounds.length > count || !rounds.every(round => settlementRound(round, roomId)) ||
      !roomExpenses(finalized, roomId) || finalized.length !== count || !consistentPolicies(finalized)) return false
  const sizes = new Map<string, number>()
  for (const item of finalized) {
    if (item.deletedAt !== null || item.settlementRoundId === null) return false
    sizes.set(item.settlementRoundId, (sizes.get(item.settlementRoundId) ?? 0) + 1)
  }
  return sizes.size === rounds.length && new Set(rounds.map(round => round.id)).size === rounds.length &&
    rounds.every((round, index) => sizes.get(round.id) === round.expenseCount && (!index || rounds[index-1].sequence < round.sequence))
}

export function sameRoomViewer(first: Membership, second: Membership) {
  return first.id === second.id && first.participantId === second.participantId &&
    first.membershipVersion === second.membershipVersion && first.isOrganizer === second.isOrganizer
}

async function readRoomHistory(guest: string, roomId: string, previous?: HistorySnapshot, signal?: AbortSignal): Promise<HistorySnapshot> {
  const cached = previous?.guest === guest && previous.details.room.id === roomId &&
    previous.details.room.membershipVersion !== undefined &&
    completeHistoryPair(previous.rounds, previous.finalized, roomId, previous.finalizedCount) ? previous : undefined
  const hint = cached ? '&knownFinalized=' + cached.finalizedCount : ''
  type Wire = ActiveSnapshot & { rounds: SettlementRound[] | null; finalized: RoomExpense[] | null }
  const snapshot = await request(`${expensesPath(roomId)}?include=active${hint}&pairedHistory=1`,
    (value): value is Wire => {
      if (!activeSnapshot(value, roomId) || !('finalized' in value) || !('rounds' in value)) return false
      if (value.finalized === null && value.rounds === null) return cached?.finalizedCount === value.finalizedCount
      return completeHistoryPair(value.rounds, value.finalized, roomId, value.finalizedCount)
    }, { guest, signal })
  if (snapshot.rounds !== null && snapshot.finalized !== null) return { ...snapshot, guest, rounds: snapshot.rounds, finalized: snapshot.finalized }
  if (!cached || !sameRoomViewer(cached.details.room, snapshot.details.room)) {
    // A concurrent return/rebind can change generation without changing the immutable count.
    return readRoomHistory(guest, roomId, undefined, signal)
  }
  return { ...snapshot, guest, rounds: cached.rounds, finalized: cached.finalized }
}

function settlementDetail(value: unknown, roomId: string, id: string): value is SettlementDetail {
  if (!record(value) || !settlementRound(value.round, roomId) || value.round.id !== id ||
    !settlementSelection(value.selection) || !balances(value.balances) || !roomExpenses(value.expenses, roomId) ||
    !record(value.audit) || value.audit.action !== 'round_finalized' ||
    value.audit.actorParticipantId !== value.round.finalizedByParticipantId || value.audit.occurredAt !== value.round.finalizedAt ||
    value.round.expenseCount !== value.expenses.length ||
    value.expenses.some(({ settlementRoundId, deletedAt }) => settlementRoundId !== id || deletedAt !== null) ||
    !sameSettlementSelection(value.selection, value.expenses.map(({ id, revision }) => ({ expenseId: id, expectedRevision: revision })))) return false
  return matchesExpenseBalances(value.expenses, value.balances) && consistentPolicies(value.expenses)
}

const settlementsPath = (roomId: string) => `/api/rooms/${encodeURIComponent(roomId)}/settlements` as const
function transfer(value: unknown): value is Transfer {
  return record(value) && isId(value.fromParticipantId) && isId(value.toParticipantId) &&
    value.fromParticipantId!==value.toParticipantId && timestamp(value.amount) && value.amount>0
}
type CalculationMetadata = Omit<Calculation,'pairs'|'hasFinalized'>

function calculationMetadata(value: unknown, room: string, viewer?: string): value is CalculationMetadata & Record<string,unknown> {
  return record(value) && record(value.room) && value.room.id===room && displayName(value.room.name) &&
    (value.room.currency === undefined || isRoomCurrency(value.room.currency)) &&
    (value.room.closedAt===null || timestamp(value.room.closedAt)) && isId(value.participantId) &&
    (!viewer || value.participantId===viewer) && timestamp(value.revision) &&
    (value.rosterVersion===undefined || timestamp(value.rosterVersion)) && typeof value.pendingInvolvement==='boolean'
}

function calculation(value: unknown, room: string, viewer?: string): value is Calculation {
  return calculationMetadata(value,room,viewer) && typeof value.hasFinalized==='boolean' &&
    Array.isArray(value.pairs) && value.pairs.every((pair:unknown) => {
      if (!record(pair) || !record(pair.peer) || !isId(pair.peer.id) || pair.peer.id===value.participantId ||
        !displayName(pair.peer.name) || !timestamp(pair.outgoing) || !timestamp(pair.incoming) ||
        !Array.isArray(pair.contributions)) return false
      let balance=0n
      const ids=new Set<string>()
      for (const entry of pair.contributions) {
        if (!record(entry) || !isId(entry.id) || ids.has(entry.id) || typeof entry.description!=='string' ||
          !isAllocationPolicy(entry.allocationPolicy) || (entry.direction!=='incoming' && entry.direction!=='outgoing') ||
          !timestamp(entry.amount) || entry.amount===0) return false
        ids.add(entry.id)
        balance+=BigInt(entry.amount)*(entry.direction==='outgoing'?1n:-1n)
      }
      return BigInt(pair.outgoing)===(balance>0n?balance:0n) && BigInt(pair.incoming)===(balance<0n?-balance:0n)
    }) && new Set(value.pairs.map(({peer})=>peer.id)).size===value.pairs.length
}
function knownCalculation(cached: Calculation | undefined, room: string, viewer?: string) {
  return calculation(cached, room, viewer) && cached.rosterVersion !== undefined
    ? '&knownCalculation=' + encodeURIComponent(calculationCacheKey(cached.participantId, cached.revision, cached.rosterVersion))
    : ''
}

function parseCalculation(value: unknown, room: string, viewer?: string, cached?: Calculation): Calculation | undefined {
  if (calculation(value, room, viewer)) return value
  if (cached && calculationMetadata(value, room, cached.participantId) && (!viewer || value.participantId === viewer) &&
      value.pairs === null && value.hasFinalized === null && value.revision === cached.revision &&
      value.rosterVersion === cached.rosterVersion) {
    return { ...value, pairs: cached.pairs, hasFinalized: cached.hasFinalized }
  }
}

// Free-profile snapshots do not identify who changed the profile.
export type FreeProfileChange = ['add', name: string] | ['rename', id: string, name: string] | ['remove', id: string]
const localProfileChanges = new Map<string, Map<symbol, number>>()
const profileChangeKey = (guest: string, room: string, change: FreeProfileChange) => JSON.stringify([guest, room, ...change])

export function recentlyChangedFreeProfile(guest: string, room: string, change: FreeProfileChange) {
  const attempts = localProfileChanges.get(profileChangeKey(guest, room, change))
  return attempts !== undefined && Array.from(attempts.values()).some(expiry => expiry > Date.now())
}

async function trackFreeProfileChange<T>(guest: string, room: string, change: FreeProfileChange, write: () => Promise<T>) {
  const now = Date.now()
  for (const [key, attempts] of localProfileChanges) {
    for (const [id, expiry] of attempts) if (expiry <= now) attempts.delete(id)
    if (!attempts.size) localProfileChanges.delete(key)
  }
  const key = profileChangeKey(guest, room, change)
  const attempts = localProfileChanges.get(key) ?? new Map<symbol, number>()
  const attempt = Symbol()
  attempts.set(attempt, now + 30_000)
  localProfileChanges.set(key, attempts)
  try { return await write() }
  catch (error) {
    // A definite refusal cannot explain a later snapshot. A lost response may.
    if (!isAmbiguousWrite(error)) attempts.delete(attempt)
    throw error
  }
}

export const api = {
  session: (signal?: AbortSignal, activity = false, guest?: string) => request('/api/session', session, { signal, activity, guest }),
  sessionStatus: (guest: string, signal: AbortSignal) => request('/api/session/status',
    (value): value is { guestId: string } => record(value) && exactKeys(value, 'guestId') && session(value) && value.guestId === guest,
    { guest, signal, timeoutMs: 5_000 }),
  createSession: () => request('/api/session', session, { method: 'POST' }),
  rooms: (guest: string, signal?: AbortSignal) => request('/api/rooms', memberships, { guest, signal }),
  room: (guest: string, id: string, signal?: AbortSignal, includeFinalizedCount = false) =>
    request(`/api/rooms/${encodeURIComponent(id)}${includeFinalizedCount ? '?include=finalizedCount' : ''}`, details, { guest, signal }),
  invitation: (guest: string, id: string, signal?: AbortSignal) =>
    request(`/api/rooms/${encodeURIComponent(id)}/invitation`, invitation, { guest, signal }),
  issueProfileInvitation: (guest: string, room: string, participantId: string) =>
    request(`/api/rooms/${encodeURIComponent(room)}/profile-invitation`, (value): value is { invitationUrl: string } => {
      const url = record(value) && typeof value.invitationUrl === 'string' ? URL.parse(value.invitationUrl) : null
      return !!url && url.origin === location.origin && url.pathname === '/join' && !url.search && !url.username && !url.password
        && url.hash.startsWith('#' + profileInvitationPrefix)
        && invitationTokenPattern.test(url.hash.slice(1 + profileInvitationPrefix.length))
    }, { guest, method: 'POST', body: { participantId } }),
  previewProfileInvitation: (guest: string, profileToken: string, signal: AbortSignal) =>
    request('/api/invitations/preview', (value): value is ProfileInvitationPreview =>
      record(value) && record(value.room) && isId(value.room.id) && typeof value.room.name === 'string' && profile(value.profile) &&
      (value.finalized === undefined || typeof value.finalized === 'boolean') &&
      timestamp(value.claimedCount) && Array.isArray(value.claimedDisplayNames) && value.claimedDisplayNames.every(displayName) &&
      value.claimedDisplayNames.length === Math.min(invitationPageSize, value.claimedCount),
    { guest, method: 'POST', body: { profileToken }, signal }),
  redeemProfileInvitation: (guest: string, profileToken: string) =>
    request('/api/invitations/join', joined, { guest, method: 'POST', body: { profileToken } }),
  roomCreationAvailability: (signal?: AbortSignal) => request('/api/rooms/availability',
    (value): value is RoomCreationAvailability => record(value) && typeof value.available === 'boolean' && timestamp(value.resetAt) &&
      (value.limit === undefined && value.remaining === undefined ||
        timestamp(value.limit) && timestamp(value.remaining) && value.remaining <= value.limit), { signal }),
  createRoom: (guest: string, name: string, displayName: string, currency: RoomCurrency = defaultRoomCurrency) =>
    request('/api/rooms', (value): value is { room: Membership } & Invitation =>
      created(value) && (value.room.currency ?? defaultRoomCurrency) === currency,
    { guest, method: 'POST', body: { name, displayName, currency } }),
  preview: async (guest: string, credential: ReturnTarget, signal?: AbortSignal): Promise<InvitationPreview> => {
    const value = await request('/api/invitations/preview',
      (item): item is InvitationPreview | Pick<InvitationPreview, 'room' | 'returning' | 'rosterVersion'> =>
        'roomId' in credential
          ? returnPreview(item) && item.room.id === credential.roomId && item.returning?.allowed === true
          : preview(item) || returnPreview(item), { guest, method: 'POST', body: { ...credential, versioned: true }, signal, includeMembership: true })
    return 'participantCount' in value ? value : {
      ...value, participantCount: 0, claimedCount: 0, claimedDisplayNames: [], unclaimedParticipants: [],
    }
  },
  previewPage: (guest: string, credential: InvitationCredential, page: InvitationPage, room: PreviewRoom, signal: AbortSignal) =>
    request('/api/invitations/preview', (value): value is InvitationContinuation => continuation(value, page, room),
      { guest, method: 'POST', body: { ...credential, page }, signal }),
  join: (guest: string, credential: InvitationCredential, identity: JoinIdentity) =>
    request('/api/invitations/join', joined, { guest, method: 'POST', body: { ...credential, ...identity } }),
  restoreMembership: (guest: string, credential: ReturnTarget, membershipVersion: number, rosterVersion: number) =>
    request('/api/invitations/restore', joined, { guest, method: 'POST', body: { ...credential, membershipVersion, rosterVersion } }),
  membershipAction: (guest: string, id: string, body: MembershipCommand) =>
    request(`/api/rooms/${encodeURIComponent(id)}/membership`, (value): value is { participantId: string } =>
      record(value) && isId(value.participantId), { guest, method: 'POST', body }),
  addParticipant: (guest: string, id: string, displayName: string, membershipVersion?: number) =>
    trackFreeProfileChange(guest, id, ['add', displayName], () =>
      request(`/api/rooms/${encodeURIComponent(id)}/participants`, unclaimed, { guest, method: 'POST', body: { displayName, membershipVersion } })),
  removeProfile: (guest: string, id: string, participantId: string, actorVersion: number, rosterVersion: number) =>
    trackFreeProfileChange(guest, id, ['remove', participantId], () =>
      request(`/api/rooms/${encodeURIComponent(id)}/remove-profile`, (value): value is { participantId: string } =>
        record(value) && value.participantId === participantId, { guest, method: 'POST', body: { participantId, actorVersion, rosterVersion } })),
  renameProfile: (guest: string, id: string, participantId: string, actorVersion: number, rosterVersion: number, displayName: string) =>
    trackFreeProfileChange(guest, id, ['rename', participantId, displayName], () =>
      request(`/api/rooms/${encodeURIComponent(id)}/rename-profile`, (value): value is { participantId: string; displayName: string } =>
        record(value) && value.participantId === participantId && value.displayName === displayName,
      { guest, method: 'POST', body: { participantId, actorVersion, rosterVersion, displayName } })),
  renameRoom: (guest: string, id: string, name: string, actorVersion: number, nameRevision: number) =>
    request(`/api/rooms/${encodeURIComponent(id)}/rename`, (value): value is { name: string } =>
      record(value) && value.name === name, { guest, method: 'POST', body: { name, actorVersion, nameRevision } }),
  deleteRoom: (guest: string, id: string) =>
    request(`/api/rooms/${encodeURIComponent(id)}/delete`, (value): value is { purgePending: boolean } =>
      record(value) && typeof value.purgePending === 'boolean', { guest, method: 'POST' }),
  formerRooms: (guest: string, after: string | null, signal: AbortSignal) =>
    request(`/api/rooms/former${after ? '?after=' + encodeURIComponent(after) : ''}`,
      (value): value is { rooms: (PreviewRoom & { pending: boolean; participantCount?: number; participantPreview?: string[]; finalized?: boolean; canReturn?: boolean })[]; nextAfter: string | null } =>
        record(value) && (value.nextAfter === null || isId(value.nextAfter)) && Array.isArray(value.rooms) &&
        value.rooms.length <= 20 && value.rooms.every((room: unknown) =>
          record(room) && isId(room.id) && typeof room.name === 'string' && typeof room.pending === 'boolean' &&
          (room.participantCount === undefined || timestamp(room.participantCount)) &&
          optionalParticipantPreview(room.participantCount, room.participantPreview) &&
          (room.canReturn === undefined || typeof room.canReturn === 'boolean') &&
          (room.finalized === undefined || typeof room.finalized === 'boolean')), { guest, signal }),
  accessOptions: (guest: string, signal?: AbortSignal) => request('/api/profile-access', accessOptions, { guest, signal }),
  issueAccess: (guest: string, purpose: AccessPurpose) => request('/api/profile-access',
    (value): value is AccessCredential => accessCredential(value, purpose), { guest, method: 'POST', body: { purpose } }),
  revokeAccess: (guest: string, credentialId: string | null) =>
    request('/api/profile-access', empty, { guest, method: 'DELETE', body: { credentialId } }),
  accessPreview: (token: string, signal: AbortSignal) =>
    request('/api/profile-access/preview', accessPreview, { signal, method: 'POST', body: { token } }),
  redeemAccess: (token: string, receiver: AccessReceiver) =>
    request('/api/profile-access/redeem', accessReceipt, { method: 'POST', body: { token, receiver } }),
  accessStatus: (guest: string, credentialId: string, signal: AbortSignal) =>
    request('/api/profile-access/status', accessStatus, { guest, credentialId, signal, timeoutMs: 5_000 }),
  expenses: (guest: string, roomId: string, signal?: AbortSignal) =>
    request(expensesPath(roomId), (value): value is { expenses: RoomExpense[] } =>
      record(value) && roomExpenses(value.expenses, roomId) && consistentPolicies(value.expenses), { guest, signal }),
  roomOverview: readRoomOverview,
  roomHistory: readRoomHistory,
  expense: (guest: string, roomId: string, id: string, signal?: AbortSignal) =>
    request(expensePath(roomId, id), expenseRecoveryResponse(roomId, id), { guest, signal }),
  createExpense: (guest: string, roomId: string, body: ExpenseFields, attempt: Required<RoomIntent> & { participantId: string; operationId: string }, includeOverview = false) =>
    expenseMutation(expensesPath(roomId), roomId, (value): value is { expense: RoomExpense } =>
      expenseResponse(roomId, undefined, newAllocationPolicy)(value) && value.expense.createdByParticipantId === attempt.participantId &&
      value.expense.deletedAt === null, { guest, method: 'POST', body, intent: attempt, operationId: attempt.operationId }, includeOverview),
  editExpense: (guest: string, roomId: string, id: string, fields: ExpenseFields, expectedRevision: number, intent?: RoomIntent, impactDigest?: string, includeOverview = false) =>
    expenseMutation(expensePath(roomId, id), roomId, expenseResponse(roomId, id), { guest, method: 'PATCH', intent, body: { ...fields, expectedRevision, impactDigest } }, includeOverview),
  deleteExpense: (guest: string, roomId: string, id: string, expectedRevision: number, intent?: RoomIntent, impactDigest?: string, includeOverview = false) =>
    expenseMutation(expensePath(roomId, id), roomId, expenseTombstone(roomId, id), { guest, method: 'DELETE', intent, body: { expectedRevision, impactDigest } }, includeOverview),
  pendingSettlement: (guest: string, roomId: string, signal?: AbortSignal) =>
    request(`${settlementsPath(roomId)}/pending`, (value): value is { expenses: RoomExpense[] } =>
      record(value) && roomExpenses(value.expenses, roomId) &&
      value.expenses.every(({ deletedAt, settlementRoundId }) => deletedAt === null && settlementRoundId === null) &&
      consistentPolicies(value.expenses), { guest, signal }),
  previewSettlement: (guest: string, roomId: string, selection: readonly SettlementSelection[], signal?: AbortSignal, intent?: RoomIntent) =>
    request(`${settlementsPath(roomId)}/preview`, (value): value is SettlementPreview =>
      record(value) && settlementSelection(value.selection) && sameSettlementSelection(selection, value.selection) &&
      balances(value.balances) && (value.departedNames === undefined ||
        Array.isArray(value.departedNames) && value.departedNames.every(displayName)), { guest, signal, intent, method: 'POST', body: { selection } }),
  finalizeSettlement: (guest: string, roomId: string, selection: readonly SettlementSelection[], participantId: string, intent?: RoomIntent, confirmDeparted?: true) =>
    request(settlementsPath(roomId), (value): value is { round: SettlementRound } =>
      record(value) && settlementRound(value.round, roomId) && value.round.expenseCount === selection.length &&
      value.round.finalizedByParticipantId === participantId, { guest, intent, method: 'POST', body: { selection, confirmed: true, confirmDeparted } }),
  settlementRounds: (guest: string, roomId: string, signal?: AbortSignal) =>
    request(settlementsPath(roomId), (value): value is { rounds: SettlementRound[] } =>
      record(value) && Array.isArray(value.rounds) && value.rounds.length <= 150 &&
      value.rounds.every((round) => settlementRound(round, roomId)) &&
      new Set(value.rounds.map(({ id }) => id)).size === value.rounds.length &&
      value.rounds.every((round, index, list) => index === 0 || list[index - 1].sequence < round.sequence), { guest, signal }),
  settlementRound: (guest: string, roomId: string, id: string, signal?: AbortSignal) =>
    request(`${settlementsPath(roomId)}/${encodeURIComponent(id)}`, (value): value is SettlementDetail =>
      settlementDetail(value, roomId, id), { guest, signal }),
  calculation: async (guest: string, room: string, signal?: AbortSignal, viewer?: string, cached?: Calculation): Promise<Calculation> => {
    const hint = knownCalculation(cached, room, viewer)
    const response = await request(`/api/rooms/${encodeURIComponent(room)}/calculations${hint ? '?' + hint.slice(1) : ''}`,
      record, { guest, signal })
    const next = parseCalculation(response, room, viewer, hint ? cached : undefined)
    if (!next) throw new ApiError(502, 'invalid_response')
    return next
  },
  roomAllowance: (guest: string, signal?: AbortSignal) =>
    request('/api/rooms/allowance',(value): value is RoomAllowance =>
      record(value) && value.limit === 1 && (value.remaining === 0 && timestamp(value.resetAt) ||
        value.remaining === 1 && value.resetAt === null), {guest,signal}),
  deletionState: (guest:string,id:string)=>
    request(`/api/rooms/${encodeURIComponent(id)}/delete`,(value): value is {state:'gone'|'pending'|'available'}=>
      record(value)&&(value.state==='gone'||value.state==='pending'||value.state==='available'),{guest}),
}
export function isAmbiguousWrite(error: unknown) {
  return error instanceof ApiError && (error.status === 0 || error.status >= 500 ||
    error.code === 'invalid_response' || error.code === 'invalid_financial_protocol')
}

const roomTimeOptions = {
  day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
} as const
const roomTimeFormats = {
  'uk-UA': new Intl.DateTimeFormat('uk-UA', roomTimeOptions),
  'en-GB': new Intl.DateTimeFormat('en-GB', roomTimeOptions),
}

export function formatRoomTime(value: Date | number, locale: keyof typeof roomTimeFormats = 'uk-UA') {
  return roomTimeFormats[locale].format(value)
}

export type ApiMessageLanguage = 'uk' | 'en'

export function roomCreationBudgetMessage(resetAt?: number, language: ApiMessageLanguage = 'uk') {
  if (language === 'en') {
    const message = 'Today’s shared room creation limit has been reached.'
    return resetAt === undefined ? message : message + ' You can create a room again at ' + formatRoomTime(resetAt, 'en-GB') + '.'
  }
  const message = 'Спільний ліміт кімнат на сьогодні вичерпано.'
  return resetAt === undefined ? message : message + ' Створення знову буде доступне ' +
    formatRoomTime(resetAt) + '.'
}

export function apiMessage(error: unknown, language: ApiMessageLanguage = 'uk'): string {
  if (error instanceof ApiError && error.code === 'room_creation_budget') return roomCreationBudgetMessage(error.retryAt, language)
  if (language === 'en' && error instanceof ApiError && error.code === 'room_day_used') return 'Your room creation limit has been reached.' +
    (error.retryAt ? ' You can create another room at ' + formatRoomTime(error.retryAt, 'en-GB') + '.' : '')
  if (error instanceof ApiError && error.code === 'room_day_used') return 'Твій ліміт створення кімнат вичерпано.' +
    (error.retryAt ? ' Наступну можна буде створити ' + formatRoomTime(error.retryAt) + '.' : '')
  if (!(error instanceof ApiError)) return language === 'en' ? 'Something went wrong. Try again.' : 'Сталася помилка. Спробуй ще раз.'
  const messages: Record<string, readonly [string, string]> = {
    calculation_read_failed: ['Не вдалося завантажити розрахунки.', 'Could not load your balances.'],
    invalid_body: ['Перевір введені дані й спробуй ще раз.', 'Check what you entered and try again.'],
    expense_operation_conflict: ['Цю покупку вже збережено з іншими даними. Відкрий витрату зі списку, щоб її змінити.', 'This purchase was saved with different details. Open the expense in the list to edit it.'],
    financial_client_update_required: ['Перезавантаж сторінку, щоб оновити застосунок, і перевір витрати й розрахунки перед новою дією.', 'Reload the page to update the app. Check expenses and balances before trying again.'],
    invalid_financial_protocol: ['Версії застосунку й сервера різняться. Перезавантаж сторінку й перевір збережені витрати й розрахунки.', 'The app and server versions differ. Reload the page and check your saved expenses and balances.'],
    session_required: ['Сесія більше не діє. Для доступу до цієї кімнати потрібна попередня сесія.', 'Your session has expired. Reopen this room from the browser where you joined it.'],
    identity_changed: ['Сесія змінилася. Повернися на головну й відкрий кімнату зі свого списку.', 'Your session has changed. Go to the homepage and open the room from My rooms.'],
    room_not_found: ['Кімната недоступна для цієї сесії.', 'This room is unavailable to your session.'],
    room_closed: ['Кімнату закрито.', 'This room is closed.'],
    membership_changed: ['Участь або список людей змінилися. Онови дані й перевір дію ще раз.', 'Room membership has changed. Refresh the data and review your action.'],
    departed_settlement_confirmation_required: ['Переглянь попередження про людей, які вже вийшли з кімнати.', 'Review the warning about people who have left the room.'],
    settlement_selection_conflict: ['Вибрані витрати змінилися. Перевір список і відкрий новий підрахунок.', 'The selected expenses have changed. Check the list and start a new settlement.'],
    settlement_expense_not_found: ['Деякі вибрані витрати більше недоступні. Перевір список і відкрий новий підрахунок.', 'Some selected expenses are unavailable. Check the list and start a new settlement.'],
    expense_not_found: ['Ця витрата недоступна.', 'This expense is unavailable.'],
    expense_deleted: ['Цю витрату вже видалено.', 'This expense has already been deleted.'],
    expense_finalized: ['Цю витрату вже пораховано. Її більше не можна змінити.', 'This expense is already settled and can no longer be changed.'],
    expense_creator_required: ['Редагувати й видаляти витрату може її автор.', 'Only the person who added this expense can edit or delete it.'],
    settlement_organizer_required: ['Підрахунок підтверджує організатор кімнати.', 'Only the room organizer can confirm the settlement.'],
    profile_creation_finalized: ['Підрахунок завершено. Для вступу потрібне одноразове запрошення від учасника кімнати.', 'The room is settled. To join, get a one-time invitation from a room member.'],
    roster_full: ['Усі 15 місць для профілів зайняті. Можна скористатися наявним вільним профілем.', 'All 15 profile slots are taken. You can still claim an available profile.'],
    foreign_room_limit: ['Ти вже маєш участь в іншій кімнаті. Місце звільниться після завершення її строку.', 'You already participate in another room. You can join this one after the other room expires.'],
    expense_limit_reached: [`Усі ${occupiedExpenseLimit} місць для витрат зайняті. Видали свою непораховану витрату, щоб звільнити місце.`, `All ${occupiedExpenseLimit} expense slots are full. Delete one of your unsettled expenses to free a slot.`],
    beta_add_limit: [`Використано всі ${expenseAdditionLimit} додавань. Додати витрату вже не можна, навіть якщо є вільні місця.`, `All ${expenseAdditionLimit} expense additions have been used. You cannot add another expense, even if slots are free.`],
    beta_edit_limit: [`Використано всі ${expenseEditLimit} редагувань. Витрати ще можна видалити або порахувати.`, `All ${expenseEditLimit} expense edits have been used. You can still delete or settle expenses.`],
    beta_finalized: ['Фінальний підрахунок уже збережено.', 'The final settlement has already been saved.'],
    invalid_participants: ['Список людей змінився. Онови його й перевір платника та вибраних людей.', 'The participant list has changed. Refresh it and check the payer and selected people.'],
    profile_removal_unavailable: ['Цей профіль уже зайнято, видалено або використано у витратах.', 'This profile has been claimed, deleted, or used in an expense.'],
    profile_rename_unavailable: ['Цей профіль уже зайнято або видалено.', 'This profile has been claimed or deleted.'],
    room_name_changed: ['Назву вже змінено. Перевір актуальну назву й спробуй ще раз.', 'The room name has changed. Check the current name and try again.'],
    pending_expenses_exist: ['Спочатку потрібно порахувати всі незавершені витрати.', 'Settle all pending expenses first.'],
    invalid_recovery: ['Це посилання недійсне, прострочене, відкликане або вже використане.', 'This link is invalid, expired, revoked, or already used.'],
    receiver_changed: ['Активна сесія в цьому браузері змінилася. Переглянь умови ще раз.', 'The active session in this browser has changed. Review the details again.'],
    already_connected: ['Цей браузер уже має доступ до цього профілю. Відкрий посилання на іншому пристрої.', 'This browser already has access to this profile. Open the link on another device.'],
    recovery_in_progress: ['Відновлення доступу ще триває.', 'Access recovery is still in progress.'],
    organizer_required: ['Запрошення доступне організатору кімнати.', 'Only the room organizer can send this invitation.'],
    invitation_not_found: ['Кімната недоступна.', 'Room unavailable.'],
    profile_invitation_required: ['Після підрахунку потрібне одноразове запрошення від учасника кімнати.', 'Once a room is settled, you need a one-time invitation from a room member.'],
    profile_invite_unavailable: ['Для цього профілю вже не можна створити запрошення.', 'An invitation can no longer be created for this profile.'],
    invitation_or_profile_not_found: ['Запрошення або вибране ім’я більше недоступне.', 'The invitation or selected profile is no longer available.'],
    name_taken: ['Таке ім’я вже є в кімнаті. Введи інше або вибери доступний профіль.', 'This name is already in the room. Enter another name or choose an available profile.'],
    preview_changed: ['Список людей змінився. Онови запрошення.', 'The participant list has changed. Refresh the invitation.'],
    profile_unavailable: ['Цей профіль уже зайнято. Вибери інше ім’я.', 'This profile has already been claimed. Choose another name.'],
    active_room_exists: ['У тебе вже є відкрита кімната.', 'You already have an open room.'],
    already_joined: ['Ти вже є в цій кімнаті.', 'You’re already in this room.'],
    network_failure: ['Не вдалося з’єднатися. Перевір інтернет і спробуй ще раз.', 'Could not connect. Check your internet connection and try again.'],
    https_required: ['Для доступу до кімнат відкрий сайт через HTTPS.', 'Open the site over HTTPS to access rooms.'],
  }
  if (error.status === 429) {
    const seconds = Math.max(1, Math.ceil(((error.retryAt ?? Date.now() + 60_000) - Date.now()) / 1000))
    return language === 'en' ? `Too many attempts. Try again in ${seconds} sec.` : `Забагато спроб. Спробуй через ${seconds} с.`
  }
  const fallback = ['Сервіс поки недоступний. Спробуй ще раз.', 'The service is temporarily unavailable. Try again.']
  return (Object.hasOwn(messages, error.code) ? messages[error.code] : fallback)[language === 'en' ? 1 : 0]
}
