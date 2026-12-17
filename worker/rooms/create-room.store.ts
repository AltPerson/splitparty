import { defaultRoomCurrency } from '../../domain/room-currency'
import type { RoomCurrency } from '../../domain/room-currency'
import type { ParticipantName } from '../../domain/room-names'
import { liveSession, sessionBindings, withRoomCode } from '../room-store'
import type { Invitation, Membership, Session } from '../room-store'

export type CreateRoomInput = {
  session: Session
  name: string
  profile: ParticipantName
  token: string
  dailyLimit: number | null
  currency?: RoomCurrency
}

type CreateRoomResult =
  | { kind: 'created'; room: Membership & Invitation }
  | { kind: 'personal_limit' }
  | { kind: 'owner_conflict' }
  | { kind: 'not_inserted' }

export async function createRoom(db: D1Database, input: CreateRoomInput): Promise<CreateRoomResult> {
  const { session, name, profile, token, dailyLimit, currency = defaultRoomCurrency } = input
  const id = crypto.randomUUID()
  const participant = crypto.randomUUID()

  // Retry the whole batch on code collisions. Only the join code changes between attempts.
  async function insert(code: string): Promise<CreateRoomResult> {
    const [room] = await db.batch<{ created_at: number }>([
      db.prepare(`INSERT INTO rooms (id, organizer_guest_id, name, currency, created_at)
        SELECT ?, ?, ?, ?, unixepoch() WHERE EXISTS (${liveSession})
          AND (? IS NULL OR coalesce((SELECT successful_creations FROM room_creation_days
            WHERE utc_day = unixepoch() / 86400), 0) < ?)
        RETURNING created_at`)
        .bind(id, session.guestId, name, currency, ...sessionBindings(session), dailyLimit, dailyLimit),
      db.prepare(`INSERT INTO participants (id, room_id, guest_id, display_name, normalized_name, created_at, claimed_at)
        SELECT ?, id, ?, ?, ?, created_at, created_at FROM rooms WHERE id = ?`)
        .bind(participant, session.guestId, profile.display, profile.normalized, id),
      db.prepare(`INSERT INTO room_invitations (room_id, token, join_code)
        SELECT id, ?2, ?3 FROM rooms WHERE id = ?1`).bind(id, token, code),
    ])
    const inserted = room.results[0]
    if (!inserted) return { kind: 'not_inserted' }

    return {
      kind: 'created',
      room: {
        id, name, currency, name_revision: 0, created_at: inserted.created_at, closed_at: null,
        is_organizer: 1, participant_id: participant, membership_state: 'active', membership_version: 0,
        roster_version: 1, can_delete: 1, first_used_at: null, token, join_code: code,
      },
    }
  }

  try {
    return await withRoomCode(insert)
  } catch (error) {
    if (!(error instanceof Error)) throw error
    const { message } = error
    if (message.includes('room_day_used')) return { kind: 'personal_limit' }
    if (message.includes('active_room_exists') || message.includes('UNIQUE constraint failed: rooms.organizer_guest_id')) {
      return { kind: 'owner_conflict' }
    }
    throw error
  }
}

export async function roomAllowance(db: D1Database, session: Session) {
  const result = await db.prepare(`SELECT (SELECT expires_at FROM room_creator_cooldowns
    WHERE guest_id = ? AND expires_at > unixepoch()) AS resetAt
    WHERE EXISTS (${liveSession})`).bind(session.guestId, ...sessionBindings(session)).first<{ resetAt: number | null }>()
  return result && { resetAt: result.resetAt, limit: 1, remaining: result.resetAt === null ? 1 : 0 }
}

export async function creationAvailability(db: D1Database, limit: number | null) {
  const state = await db.prepare(`SELECT unixepoch() AS now, coalesce((SELECT successful_creations
    FROM room_creation_days WHERE utc_day=unixepoch()/86400),0) AS used`).first<{ now: number; used: number }>()
  if (!state) throw new Error('Missing room creation state')

  const resetAt = (Math.floor(state.now / 86_400) + 1) * 86_400
  if (limit === null) return { available: true, resetAt }
  return { available: state.used < limit, resetAt, limit, remaining: Math.max(0, limit - state.used) }
}
