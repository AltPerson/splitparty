import { profileInvitationPrefix } from '../../domain/invitation-preview'
import { apiError, exactKeys, hashSecret, newSecret, reply, secretPattern, validId } from '../http/http-security'
import { isSessionLive } from './room-store'
import type { Session } from './room-store'
import { issueProfileInvite, previewProfileInvite, profileInviteRefusal, redeemProfileInvite } from './profile-invitation.store'

type InvitationRequest = { db: D1Database; session: Session; data: Record<string, unknown> }
type IssueRequest = InvitationRequest & { id: string; url: URL }
type TokenRequest = InvitationRequest & { action: 'preview' | 'join'; now: number }

export async function handleIssueProfileInvite({ db, session, data, id, url }: IssueRequest) {
  if (!exactKeys(data, 'participantId') || !validId(data.participantId)) return apiError(400, 'invalid_body')

  const token = newSecret()
  const issued = await issueProfileInvite(db, id, data.participantId, session, await hashSecret(token))
  if (!issued) {
    const code = await profileInviteRefusal(db, id, session)
    if (code === 'session_required') return apiError(401, code)
    if (code === 'room_not_found') return apiError(404, code)
    return apiError(409, code)
  }

  const link = new URL('/join', url.origin)
  link.hash = profileInvitationPrefix + token
  return reply({ invitationUrl: link.href }, 201)
}

export async function handleProfileToken({ action, db, session, data, now }: TokenRequest) {
  const { profileToken } = data
  if (!exactKeys(data, 'profileToken') || typeof profileToken !== 'string' || !secretPattern.test(profileToken)) {
    return apiError(400, 'invalid_body')
  }

  const hash = await hashSecret(profileToken)
  if (action === 'preview') {
    const preview = await previewProfileInvite(db, hash, session)
    if (preview) return reply(preview)
  } else {
    const joined = await redeemProfileInvite(db, hash, session, now)
    if (joined) {
      return { response: reply(joined), roomToNotify: validId(joined.roomId) ? joined.roomId : null }
    }
  }
  return await isSessionLive(db, session) ? apiError(404, 'invitation_not_found') : apiError(401, 'session_required')
}
