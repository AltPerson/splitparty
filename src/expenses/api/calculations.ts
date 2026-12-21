import { calculationCacheKey } from '../../../domain/financial-protocol'
import { isRoomCurrency } from '../../../domain/room-currency'
import { isAllocationPolicy } from '../../../domain/settlement'
import { ApiError, displayName, isId, record, request, timestamp, type Calculation } from '../../transport/api'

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
export function knownCalculation(cached: Calculation | undefined, room: string, viewer?: string) {
  return calculation(cached, room, viewer) && cached.rosterVersion !== undefined
    ? '&knownCalculation=' + encodeURIComponent(calculationCacheKey(cached.participantId, cached.revision, cached.rosterVersion))
    : ''
}

export function parseCalculation(value: unknown, room: string, viewer?: string, cached?: Calculation): Calculation | undefined {
  if (calculation(value, room, viewer)) return value
  if (cached && calculationMetadata(value, room, cached.participantId) && (!viewer || value.participantId === viewer) &&
      value.pairs === null && value.hasFinalized === null && value.revision === cached.revision &&
      value.rosterVersion === cached.rosterVersion) {
    return { ...value, pairs: cached.pairs, hasFinalized: cached.hasFinalized }
  }
}

export async function readCalculation({ guest, room, signal, viewer, cached }: {
  guest: string; room: string; signal?: AbortSignal; viewer?: string; cached?: Calculation
}): Promise<Calculation> {
  const hint = knownCalculation(cached, room, viewer)
  const response = await request(`/api/rooms/${encodeURIComponent(room)}/calculations${hint ? '?' + hint.slice(1) : ''}`,
    record, { guest, signal })
  const next = parseCalculation(response, room, viewer, hint ? cached : undefined)
  if (!next) throw new ApiError(502, 'invalid_response')
  return next
}
