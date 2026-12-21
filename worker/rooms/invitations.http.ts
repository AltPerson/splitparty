import { invitationPageSize } from '../../domain/invitation-preview'
import type { InvitationPage } from '../../domain/invitation-preview'
import { apiError, exactKeys, isRecord, reply, revision } from '../http/http-security'
import { isSessionLive } from './room-store'
import type { InvitationCredential, Session } from './room-store'
import { checkRoomCodeLimit } from './invitation-credential.http'
import { invitePreview, memberInvitation } from './invitations.store'
import { memberWriteError } from './member-write-error'
import { readReturnOffer } from './room-return.store'
import { invitationView } from './room-views'

export async function handleMemberInvitation({ db, id, session, url }: {
  db: D1Database; id: string; session: Session; url: URL
}) {
  const invite = await memberInvitation(db, id, session)
  if (invite) return reply(invitationView(url, invite))
  if (!await isSessionLive(db, session)) return apiError(401, 'session_required')
  return await memberWriteError(db, id, session, 'invitation')
}

function invitationPage(value: unknown): InvitationPage | null {
  if (!isRecord(value) || (!exactKeys(value, 'group', 'offset', 'participantCount', 'claimedCount') &&
    !exactKeys(value, 'group', 'offset', 'participantCount', 'claimedCount', 'rosterVersion'))) return null
  const { group, offset, participantCount, claimedCount, rosterVersion } = value
  if ((group !== 'claimed' && group !== 'unclaimed') ||
    typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset <= 0 || offset % invitationPageSize !== 0 ||
    typeof participantCount !== 'number' || !Number.isSafeInteger(participantCount) ||
    typeof claimedCount !== 'number' || !Number.isSafeInteger(claimedCount) || claimedCount < 0 || claimedCount > participantCount ||
    offset >= (group === 'claimed' ? claimedCount : participantCount - claimedCount) ||
    (rosterVersion !== undefined && !revision(rosterVersion))) return null
  return { group, offset, participantCount, claimedCount, rosterVersion }
}

function parsePreview(data: Record<string, unknown>, key: InvitationCredential['kind']) {
  if (exactKeys(data, key)) return { versioned: false, page: null }
  if (data.versioned === true && exactKeys(data, key, 'versioned')) return { versioned: true, page: null }
  if (!exactKeys(data, key, 'page')) return
  const page = invitationPage(data.page)
  if (page) return { versioned: false, page }
}

export async function handleInvitationPreview({ request, db, session, credential, data, now }: {
  request: Request
  db: D1Database
  session: Session
  credential: InvitationCredential
  data: Record<string, unknown>
  now: number
}) {
  const preview = parsePreview(data, credential.kind)
  if (!preview) return apiError(400, 'invalid_body')
  const { page, versioned } = preview
  if (credential.kind === 'code') {
    const limited = await checkRoomCodeLimit(db, session, now)
    if (limited) return limited
  }

  const includeRoomSummary = versioned && request.headers.get('X-SplitParty-Room-Summary') === '1'
  const offer = await readReturnOffer(db, credential, session, includeRoomSummary)
  if (offer) {
    if (!versioned) return apiError(409, 'membership_changed')
    return reply(offer)
  }

  const { results: [snapshot] } = await invitePreview(db, credential, session, page)
  if (!snapshot || snapshot.finalized && !snapshot.active_member && snapshot.total === snapshot.claimed) {
    return await isSessionLive(db, session) ? apiError(404, 'invitation_not_found') : apiError(401, 'session_required')
  }
  if (snapshot.finalized && !snapshot.active_member) return apiError(409, 'profile_invitation_required')
  if (!snapshot.fresh) return apiError(409, 'preview_changed')

  const { id, name, total, claimed, retained, claimed_json, unclaimed_json } = snapshot
  return reply({
    room: { id, name }, participantCount: total, claimedCount: claimed,
    ...(versioned && request.headers.get('X-SplitParty-Membership') === '1' && { activeMember: Boolean(snapshot.active_member) }),
    ...(!page && { retainedProfileCount: retained, ...(snapshot.finalized && { finalized: true }) }),
    ...((versioned || page?.rosterVersion !== undefined) && { rosterVersion: snapshot.roster_version }),
    ...(page && { group: page.group, offset: page.offset }),
    ...(claimed_json !== undefined && { claimedDisplayNames: JSON.parse(claimed_json) }),
    ...(unclaimed_json !== undefined && { unclaimedParticipants: JSON.parse(unclaimed_json) }),
  })
}
