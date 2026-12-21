import { useNavigate } from 'react-router'
import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ApiError, invitationTokenPattern, isAmbiguousWrite } from '../../transport/api'
import { guestSession, identityChanged } from '../../identity/guest-session'
import { JoinPreviewLayout, JoinProfileChip, JoinRoster } from './JoinPreview'
import { useApiCopy, useCopy } from '../../localization/language'
import { canRetryRead, RouteFailure } from '../../shared/feedback/route-failure'
import type { ReportFailure } from '../../shared/feedback/route-failure'
import { Sheet } from '../../shared/ui/Sheet'
import { previewProfileInvitation, redeemProfileInvitation } from '../api/join-room'
import type { ProfileInvitationPreview } from '../api/join-room'
import { refreshMembershipLists } from '../memberships'
import { roomPath } from '../navigation'
import { useEntryReconciliation } from '../use-entry-reconciliation'

type ProfileInvitationProps = {
  token: string
  currentGuest: string | null | undefined
  background: ReactNode
  reportFailure: ReportFailure
}

export function ProfileInvitationEntry({ token, currentGuest, background, reportFailure }: ProfileInvitationProps) {
  const navigate = useNavigate()
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const [draft, setDraft] = useState<{ guest: string; preview: ProfileInvitationPreview }>()
  const [error, setError] = useState<unknown>()
  const [submitting, setSubmitting] = useState(false)
  const submitLock = useRef(false)
  const validToken = invitationTokenPattern.test(token)
  const preview = draft?.preview

  function matchesInvitation({ roomId, participantId }: { roomId: string; participantId: string }) {
    return preview !== undefined && roomId === preview.room.id && participantId === preview.profile.id
  }

  const reconciliation = useEntryReconciliation(
    room => matchesInvitation({ roomId: room.id, participantId: room.participantId }),
  )

  useEffect(() => {
    if (!validToken) return
    const request = new AbortController()
    const { signal } = request
    // Let StrictMode clean up the first effect before starting a guest session.
    void Promise.resolve().then(async () => {
      signal.throwIfAborted()
      const guest = await guestSession.ensure()
      const preview = await guestSession.scoped(guest, actor =>
        previewProfileInvitation({ guest: actor, profileToken: token }, signal), signal)
      if (!signal.aborted) setDraft({ guest, preview })
    }).catch(failure => {
      if (!signal.aborted) setError(failure)
    })
    return () => request.abort()
  }, [token, validToken])

  async function handleJoin() {
    if (!draft || submitLock.current || reconciliation.blocked) return
    const { guest } = draft
    const sameRoute = reconciliation.routeScope()
    const sameGuest = guestSession.feedbackScope(guest)
    submitLock.current = true
    setSubmitting(true)
    setError(undefined)
    try {
      const receipt = await guestSession.scoped(guest, actor =>
        redeemProfileInvitation({ guest: actor, profileToken: token }))
      if (!matchesInvitation(receipt)) throw new ApiError(200, 'invalid_response')

      // Leaving the route suppresses navigation but the guest's rooms still changed.
      refreshMembershipLists(guest)
      if (sameRoute() && sameGuest()) void navigate(roomPath(receipt.roomId), { replace: true })
    } catch (failure) {
      if (!sameGuest()) return
      if (!sameRoute()) {
        if (isAmbiguousWrite(failure)) refreshMembershipLists(guest)
        return
      }
      if (isAmbiguousWrite(failure)) await reconciliation.reconcile(guest)
      else setError(failure)
    } finally {
      submitLock.current = false
      if (sameRoute()) setSubmitting(false)
    }
  }

  const guestChanged = draft && currentGuest !== undefined && draft.guest !== currentGuest
  const unavailable = error instanceof ApiError && error.code === 'invitation_not_found'
  if (!validToken || guestChanged || unavailable || (!preview && error)) {
    const failure = guestChanged ? identityChanged : error ?? new ApiError(404, 'invitation_not_found')
    const retry = validToken && !guestChanged && canRetryRead(error)
    return <>
      {background}
      <RouteFailure report={reportFailure} reason={{ error: failure }} recovery={retry ? 'route' : undefined} />
    </>
  }

  if (!preview) return <>
    <div inert>{background}</div>
    <p role="status">{copy('Відкриваємо запрошення…', 'Opening invitation…')}</p>
  </>

  return <>
    {background}
    <Sheet title={copy('Приєднатися до кімнати', 'Join a room')} blurBackdrop closingDisabled={submitting} onClose={() => void navigate('/', { replace: true })}>
      {(close) => <JoinPreviewLayout room={{ name: preview.room.name, finalized: preview.finalized }}>
        <JoinRoster count={preview.claimedCount}>
          <ul className="join-names" role="list">
            {preview.claimedDisplayNames.map(displayName => <JoinProfileChip key={displayName} displayName={displayName} />)}
          </ul>
        </JoinRoster>
        <div className="surface panel form-stack">
          {error != null && <p className="field-error" role="alert">{apiMessage(error)}</p>}
          {reconciliation.followUp}
          <button className="button primary" type="button" disabled={submitting || reconciliation.blocked}
            aria-busy={submitting || undefined} onClick={() => void handleJoin()}>
            <span>{copy('Приєднатися як', 'Join as')} <bdi>{preview.profile.displayName}</bdi></span>
          </button>
          <button className="button quiet" type="button" disabled={submitting} onClick={close}>{copy('Скасувати', 'Cancel')}</button>
        </div>
      </JoinPreviewLayout>}
    </Sheet>
  </>
}
