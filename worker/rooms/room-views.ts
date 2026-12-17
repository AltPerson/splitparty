import { formatRoomCode } from '../../domain/room-codes'
import type { Membership, RoomDetailRow } from '../room-store'

export function roomView(row: Membership) {
  return {
    id: row.id, name: row.name, currency: row.currency, createdAt: row.created_at, closedAt: row.closed_at,
    participantId: row.participant_id, isOrganizer: Boolean(row.is_organizer),
    membershipVersion: row.membership_version, rosterVersion: row.roster_version, nameRevision: row.name_revision,
    canDelete: Boolean(row.can_delete),
    firstUsedAt: row.first_used_at,
  }
}

export function roomDetailsView(results: RoomDetailRow[]) {
  return {
    room: roomView(results[0]),
    participants: results.map((row) => ({
      id: row.profile_id, displayName: row.display_name, claimed: Boolean(row.claimed),
      membershipState: row.profile_state, membershipVersion: row.profile_version,
      returnGranted: Boolean(row.return_granted), canRevokeReturn: Boolean(row.can_revoke),
      canRemove: Boolean(row.can_remove),
    })),
  }
}

export function invitationView(url: URL, invitation: { token: string; join_code: string }) {
  const link = new URL('/join', url.origin)
  link.hash = invitation.token
  return { invitationUrl: link.href, joinCode: formatRoomCode(invitation.join_code) }
}
