import { expenseObligations, requireAllocationPolicy } from '../domain/settlement'
import { activeRosterPreview, liveRoom, liveSession, membershipScope, openInvitingRoom, returnableMembership, sessionBindings } from './room-store'
import type { Session } from './room-store'
import type { RoomCurrency } from '../domain/room-currency'

type ExpenseRow = { id: string; description: string; amount: number; payer_id: string; consumer_ids: string; allocation_policy: string }

type CalculationState = {name:string;currency:RoomCurrency;closed_at:number|null;viewer:string;version:number;roster_version:number;pending:number|null}
type CalculationRow = CalculationState & { names: string | null; sealed: string | null }

function pendingInvolvement(viewer: 'viewer.id' | 'p.id') {
  return `CASE WHEN EXISTS (SELECT 1 FROM expenses WHERE room_id=r.id AND deleted_at IS NULL AND settlement_round_id IS NULL)
    THEN EXISTS (SELECT 1 FROM expense_participant_refs x JOIN expenses e ON e.room_id=x.room_id AND e.id=x.expense_id
      WHERE x.room_id=r.id AND x.participant_id=${viewer} AND e.deleted_at IS NULL AND e.settlement_round_id IS NULL)
    ELSE 0 END`
}

function calculationMetadata(room: string, state: CalculationState) {
  return { room:{id:room,name:state.name,currency:state.currency,closedAt:state.closed_at}, participantId:state.viewer,
    revision:state.version, rosterVersion:state.roster_version, pendingInvolvement:Boolean(state.pending) }
}

// One statement can run alone or inside the same D1 transaction as the room snapshot.
export function calculationQuery(db: D1Database, room: string, scope: ReturnType<typeof membershipScope>, known: string | null) {
  return db.prepare(`WITH viewer AS (${scope.sql}), state AS (
    SELECT r.id AS room_id,r.name,r.currency,r.closed_at,r.roster_version,viewer.id AS viewer,
      coalesce(v.version,0) AS version,${pendingInvolvement('viewer.id')} AS pending,
      coalesce(? = viewer.id || '.' || coalesce(v.version,0) || '.' || r.roster_version,0) AS reused
    FROM viewer CROSS JOIN rooms r LEFT JOIN calculation_versions v ON v.room_id=r.id WHERE r.id=?
  )
  SELECT name,currency,closed_at,roster_version,viewer,version,pending,
    CASE WHEN NOT reused AND EXISTS (SELECT 1 FROM expenses WHERE room_id=state.room_id AND settlement_round_id IS NOT NULL)
      THEN (SELECT json_group_array(json_array(id,display_name)) FROM participants WHERE room_id=state.room_id) END AS names,
    CASE WHEN NOT reused THEN (
      SELECT json_group_array(json_object('id',id,'description',description,'amount',amount,'payer_id',payer_id,
        'consumer_ids',consumer_ids,'allocation_policy',allocation_policy)) FROM (
        SELECT e.id,e.description,e.amount,e.payer_id,e.consumer_ids,e.allocation_policy
        FROM expenses e INDEXED BY expenses_by_round CROSS JOIN expense_participant_refs x CROSS JOIN settlement_rounds r
        WHERE e.room_id=state.room_id AND e.settlement_round_id IS NOT NULL
          AND x.room_id=e.room_id AND x.participant_id=state.viewer AND x.expense_id=e.id
          AND r.room_id=e.room_id AND r.id=e.settlement_round_id AND r.sealed=1
        ORDER BY r.sequence,e.created_at,e.id
      )
    ) END AS sealed
  FROM state`).bind(...scope.values,known,room)
}

export function calculationView(room: string, row: unknown) {
  const state = row as CalculationRow
  if (state.sealed === null) return { ...calculationMetadata(room,state), hasFinalized:null, pairs:null }
  const rows = JSON.parse(state.sealed) as ExpenseRow[]
  const names = new Map<string,string>(state.names === null ? [] : JSON.parse(state.names))
  type Item = {id:string;description:string; allocationPolicy:ReturnType<typeof requireAllocationPolicy>; direction:'outgoing'|'incoming'; amount:number}
  const pairs = new Map<string,{balance:bigint;contributions:Item[]}>()
  for (const expense of rows) {
    const allocationPolicy = requireAllocationPolicy(expense.allocation_policy)
    const consumerIds = JSON.parse(expense.consumer_ids) as string[]
    if (![expense.payer_id,...consumerIds].every((id)=>names.has(id))) throw new Error('Unknown participant in sealed expense')
    for (const share of expenseObligations({amount:expense.amount,payerId:expense.payer_id,consumerIds,allocationPolicy})) {
      if (share.fromParticipantId!==state.viewer && share.toParticipantId!==state.viewer) continue
      const outgoing = share.fromParticipantId===state.viewer
      const peer = outgoing ? share.toParticipantId : share.fromParticipantId
      const pair = pairs.get(peer) ?? {balance:0n,contributions:[]}
      pair.balance += BigInt(share.amount) * (outgoing ? 1n : -1n)
      pair.contributions.push({id:expense.id,description:expense.description,allocationPolicy,
        direction:outgoing?'outgoing':'incoming',amount:share.amount})
      pairs.set(peer,pair)
    }
  }
  return { ...calculationMetadata(room,state), hasFinalized:rows.length>0,
    pairs:[...pairs].sort(([a],[b])=>a.localeCompare(b)).map(([id,{balance,contributions}])=>{
      const amount = Number(balance)
      if (!Number.isSafeInteger(amount)) throw new RangeError('Pair balance exceeds the safe integer range')
      return {peer:{id,name:names.get(id)!},outgoing:Math.max(0,amount),incoming:Math.max(0,-amount),contributions}
    }) }
}

export async function readCalculation(db: D1Database, room: string, session: Session, known?: string | null) {
  // Former participants retain their own calculations, but cannot read the active room overview.
  const row = await calculationQuery(db,room,membershipScope(room,session,{personal:true}),known ?? null).first<Record<string,unknown>>()
  return row ? calculationView(room,row) : null
}

export async function formerRooms(db: D1Database, session: Session, after: string | null) {
  const size = 20
  const {results} = await db.prepare(`WITH candidates AS MATERIALIZED (
    SELECT r.id,r.name, (${returnableMembership} AND ${openInvitingRoom}) AS can_return,
      ${pendingInvolvement('p.id')} AS pending,
      EXISTS (SELECT 1 FROM expense_participant_refs x JOIN expenses e ON e.room_id=x.room_id AND e.id=x.expense_id
        JOIN settlement_rounds s ON s.room_id=e.room_id AND s.id=e.settlement_round_id AND s.sealed=1
        WHERE x.room_id=r.id AND x.participant_id=p.id) AS calculated
    FROM participants p JOIN rooms r ON r.id=p.room_id
    WHERE p.guest_id=? AND p.room_id>? AND p.membership_state<>'active' AND ${liveRoom}
      AND EXISTS (${liveSession}) ORDER BY p.room_id LIMIT ?
    )
    SELECT r.*, CASE WHEN (pending OR calculated) AND can_return THEN ${activeRosterPreview} END AS participant_preview,
      CASE WHEN pending OR calculated THEN
      (SELECT count(*) FROM participants WHERE room_id=r.id AND membership_state='active') ELSE 0 END AS participant_count,
      CASE WHEN calculated THEN 1 WHEN pending THEN
        EXISTS (SELECT 1 FROM settlement_rounds WHERE room_id=r.id AND sealed=1) ELSE 0 END AS finalized
    FROM candidates r ORDER BY id`)
    .bind(session.guestId,after??'',...sessionBindings(session),size).all<{id:string;name:string;pending:number;calculated:number;participant_count:number;finalized:number;can_return:number;participant_preview:string|null}>()
  return { rooms:results.filter(({pending,calculated})=>pending||calculated)
    .map(({id,name,pending,participant_count,finalized,can_return,participant_preview})=>({
      id,name,pending:Boolean(pending),participantCount:participant_count,finalized:Boolean(finalized),canReturn:Boolean(can_return),
      ...(participant_preview !== null && { participantPreview: JSON.parse(participant_preview) }),
    })),
    nextAfter:results.length===size?results[size-1].id:null }
}
