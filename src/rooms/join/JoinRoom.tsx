import { useNavigate } from 'react-router'
import { useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { ApiError, isAmbiguousWrite } from '../../transport/api'
import { listRooms } from '../api/room-lists'
import type { OfferedProfile, RoomDetails } from '../../transport/api'
import { guestSession, identityChanged, queryClient, roomKey } from '../../identity/guest-session'
import { JoinPreview } from './JoinPreview'
import { useApiCopy, useCopy } from '../../localization/language'
import { RoomParticipantIcons } from '../RoomParticipantIcons'
import { RouteFailure } from '../../shared/feedback/route-failure'
import type { ReportFailure } from '../../shared/feedback/route-failure'
import { Sheet } from '../../shared/ui/Sheet'
import { joinRoom, previewInvitation, restoreMembership } from '../api/join-room'
import type { JoinIdentity, ReturnTarget } from '../api/join-room'
import { refreshMembershipLists } from '../memberships'
import { roomPath } from '../navigation'
import { useEntryReconciliation } from '../use-entry-reconciliation'
import { useInvitationRoster } from './useInvitationRoster'
import type { JoinDraft } from './useInvitationRoster'

export type { JoinDraft } from './useInvitationRoster'

type JoinChoice = JoinIdentity | 'restore'

export async function openInvitation(credential: ReturnTarget, signal: AbortSignal, expectedGuest?: string | null) {
  const guest = await guestSession.ensure()
  signal.throwIfAborted()
  if (expectedGuest && guest !== expectedGuest) throw identityChanged
  return guestSession.scoped(guest, async actor => {
    const preview = await previewInvitation(actor, credential, signal)
    const draft = { credential, preview, guest }
    if (preview.returning) return { draft, member: false }
    const member = preview.activeMember ??
      (await listRooms(actor, signal)).rooms.some(({ id }) => id === preview.room.id)
    return { draft, member }
  }, signal)
}

export function JoinRoom({ draft, background, reportFailure }: {
  draft: JoinDraft
  background: ReactNode
  reportFailure: ReportFailure
}) {
  const navigate = useNavigate()
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const { credential, guest } = draft
  const [choice, setChoice] = useState('')
  const [offered, setOffered] = useState<OfferedProfile>()
  const [message, setMessage] = useState<ReactNode>('')
  const [writing, setWriting] = useState(false)
  const pendingWrite = useRef(false)
  const roster = useInvitationRoster(draft, reportFailure, resetChoice, reportChange)
  const { preview, available, reading, readError, readRetryAt, readPreview } = roster
  const reconciliation = useEntryReconciliation(room => room.id === preview.room.id)

  function resetChoice() {
    setChoice(previous => previous === 'new' ? previous : '')
    setOffered(undefined)
  }

  function reportChange(reason: 'profile_unavailable' | 'preview_changed') {
    setMessage(reason === 'profile_unavailable'
      ? copy('Цей профіль уже зайнято. Перевір доступні профілі.', 'This profile is already taken. Check the available profiles.')
      : copy('Список людей змінився. Перевір свій вибір.', 'The participant list has changed. Check your selection.'))
  }

  function writeMembership(actor: string, identity: JoinChoice) {
    if (identity === 'restore') {
      const { returning, rosterVersion } = preview
      if (!returning || rosterVersion === undefined) throw new ApiError(409, 'membership_changed')
      return restoreMembership(actor, credential, { membershipVersion: returning.membershipVersion, rosterVersion })
    }
    if ('roomId' in credential) throw new ApiError(409, 'membership_changed')
    return joinRoom(actor, credential, identity)
  }

  async function handleJoin(identity: JoinChoice) {
    if (pendingWrite.current || !roster.canSubmit() || reconciliation.blocked) return
    pendingWrite.current = true
    setWriting(true)
    setMessage('')
    setOffered(undefined)
    const sameRoute = reconciliation.routeScope()
    const sameGuest = guestSession.feedbackScope(guest)
    try {
      // Back retires the form, but a committed write still changes the guest's lists.
      const result = await guestSession.scoped(guest, actor => writeMembership(actor, identity))
      if (result.roomId !== preview.room.id) throw new ApiError(200, 'invalid_response')

      refreshMembershipLists(guest)
      if (identity === 'restore' && preview.returning && sameGuest()) {
        // A late receipt must not evict a newer membership already opened in this tab.
        const key = roomKey(guest, result.roomId)
        const cached = queryClient.getQueryData<RoomDetails>(key)
        if ((cached?.room.membershipVersion ?? 0) <= preview.returning.membershipVersion) {
          queryClient.removeQueries({ queryKey: key, type: 'inactive' })
        }
      }
      if (sameRoute() && sameGuest()) void navigate(roomPath(result.roomId), { replace: true })
    } catch (error) {
      if (!sameGuest()) return
      if (sameRoute()) await handleJoinFailure(error)
      else if (isAmbiguousWrite(error) || (error instanceof ApiError && error.code === 'already_joined')) {
        refreshMembershipLists(guest)
      }
    } finally {
      pendingWrite.current = false
      if (sameRoute()) setWriting(false)
    }
  }

  async function handleJoinFailure(error: unknown) {
    const errorMessage = apiMessage(error)
    if (error instanceof ApiError && error.status === 429) {
      reconciliation.limit(errorMessage, error.retryAt)
      return
    }
    setMessage(errorMessage)
    if (!(error instanceof ApiError)) return
    if (error.code === 'already_joined' || isAmbiguousWrite(error)) await reconciliation.reconcile(guest)
    if (error.code === 'profile_unavailable' || error.code === 'preview_changed') {
      roster.clearRoster()
      reportChange(error.code)
      await readPreview()
    } else if (['membership_changed', 'roster_full', 'profile_creation_finalized', 'invitation_or_profile_not_found'].includes(error.code)) {
      await readPreview()
    }
    // A 404 retires the selection even if the intervening preview succeeded.
    if (error.status === 404) roster.clearRoster()
    if (error.code === 'name_taken') showNameConflict(error.nameConflict)
  }

  function showNameConflict(conflict: ApiError['nameConflict']) {
    if (!conflict) {
      setMessage(copy('Таке ім’я вже є в кімнаті. Додай прізвище або нікнейм.', 'This name is already in the room. Add a surname or nickname.'))
      return
    }
    if (conflict.claimed) {
      setMessage(<>{copy('У кімнаті вже є', 'The room already has')} <bdi>{conflict.displayName}</bdi>
        {copy('. Додай прізвище або нікнейм, щоб вас можна було розрізнити.', '. Add a surname or nickname to tell you apart.')}</>)
      return
    }
    setMessage(<>{copy('Профіль «', 'The profile “')}<bdi>{conflict.displayName}</bdi>
      {copy('» уже створено й він вільний. Якщо це ти, вибери його й підтвердь приєднання.', '” is available. If it’s yours, choose it and confirm.')}</>)
    setOffered(conflict)
  }

  const blocked = writing || reconciliation.blocked || Boolean(readRetryAt)
  const showRefresh = !available && (roster.retryable || reading === 'refresh' && !writing)
  const feedback = <>
    {message && <p className="field-error" role="alert">{message}</p>}
    {readError != null && <p className="field-error" role="alert">{apiMessage(readError)}</p>}
    {showRefresh && <button type="button" className="button soft"
      disabled={Boolean(reading || readRetryAt)} aria-busy={reading === 'refresh' || undefined}
      onClick={() => void readPreview()}>{copy('Оновити запрошення', 'Refresh invitation')}</button>}
    {reconciliation.followUp}
  </>

  const { returning } = preview
  if (returning) {
    if (!returning.allowed) return <>
      <div inert>{background}</div>
      <RouteFailure report={reportFailure} reason={{ error: new ApiError(404, 'room_not_found') }} presentation="info-toast" />
    </>
    return <>
      {background}
      <Sheet title={copy('Повернутися до кімнати', 'Return to room')} blurBackdrop onClose={() => void navigate('/', { replace: true })} closingDisabled={writing}>
        {(close) => <div className="form-stack">
          <div className="return-room-summary">
            <div className="membership-title">
              <h3><bdi>{preview.room.name}</bdi></h3>
              {returning.finalized !== undefined && <span className="room-badge">{returning.finalized ? copy('Пораховано', 'Settled') : copy('Відкрита', 'Open')}</span>}
            </div>
            {returning.participantCount !== undefined && <RoomParticipantIcons count={returning.participantCount} names={returning.participantPreview} />}
          </div>
          {feedback}
          <button type="button" className="button primary" onClick={() => void handleJoin('restore')}
            disabled={!available || blocked || Boolean(reading)}
            aria-busy={writing || undefined}><span>{copy('Повернутися як', 'Return as')} <bdi>{returning.displayName}</bdi></span></button>
          <button type="button" className="button quiet" onClick={close} disabled={writing}>{copy('Скасувати', 'Cancel')}</button>
        </div>}
      </Sheet>
    </>
  }
  return <>
    {background}
    <Sheet title={copy('Приєднатися до кімнати', 'Join a room')} blurBackdrop onClose={() => void navigate('/', { replace: true })} closingDisabled={writing}>
      {(cancel) => <JoinPreview preview={preview} available={available} choice={choice}
        choose={(value) => { setChoice(value); setMessage('') }} offered={offered}
        blocked={blocked} loading={reading} submitting={writing}
        loadMore={(group) => void readPreview(group)} join={handleJoin} feedback={feedback} cancel={cancel} />}
    </Sheet>
  </>
}
