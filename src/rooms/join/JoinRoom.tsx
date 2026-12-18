import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import type { InvitationPage } from '../../../domain/invitation-preview'
import { api, ApiError, isAmbiguousWrite } from '../../api'
import type { OfferedProfile } from '../../api'
import { formerRoomsKey, guestSession, queryClient, roomKey, roomsKey } from '../../guest-session'
import { JoinPreview } from '../../join-preview'
import { useApiCopy, useCopy } from '../../language'
import { RoomParticipantIcons } from '../../room-entry'
import { RouteFailure } from '../../route-failure'
import type { ReportFailure } from '../../route-failure'
import { Sheet } from '../../ui'
import { appendInvitationPage, joinRoom, previewInvitation, previewInvitationPage, restoreMembership } from '../api/join-room'
import type { InvitationPreview, JoinIdentity, ReturnTarget } from '../api/join-room'
import { roomPath } from '../navigation'
import type { Navigate } from '../navigation'
import { useEntryReconciliation } from '../use-entry-reconciliation'

export type JoinDraft = { credential: ReturnTarget; preview: InvitationPreview; guest: string }
type JoinChoice = JoinIdentity | 'restore'
type RosterGroup = InvitationPage['group']

export async function openInvitation(credential: ReturnTarget, signal: AbortSignal) {
  const guest = await guestSession.ensure()
  signal.throwIfAborted()
  return guestSession.scoped(guest, async actor => {
    const preview = await previewInvitation(actor, credential, signal)
    const draft = { credential, preview, guest }
    if (preview.returning) return { draft, member: false }
    const member = preview.activeMember ??
      (await api.rooms(actor, signal)).rooms.some(({ id }) => id === preview.room.id)
    return { draft, member }
  }, signal)
}

export function JoinRoom({ draft, navigate, background, reportFailure }: {
  draft: JoinDraft
  navigate: Navigate
  background: ReactNode
  reportFailure: ReportFailure
}) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const { credential, guest } = draft
  const [preview, setPreview] = useState(draft.preview)
  const [available, setAvailable] = useState(true)
  const [choice, setChoice] = useState('')
  const [offered, setOffered] = useState<OfferedProfile>()
  const [message, setMessage] = useState<ReactNode>('')
  const [readError, setReadError] = useState<unknown>()
  const [readRetryAt, setReadRetryAt] = useState(0)
  const [reading, setReading] = useState<RosterGroup | 'refresh'>()
  const [writing, setWriting] = useState(false)
  // Conflict recovery can refresh the preview while a second write is still blocked.
  const pendingRead = useRef<AbortController | null>(null)
  const pendingWrite = useRef<AbortController | null>(null)
  const reconciliation = useEntryReconciliation(room => room.id === preview.room.id, navigate)

  useEffect(() => () => {
    pendingRead.current?.abort()
    pendingWrite.current?.abort()
  }, [])

  useEffect(() => {
    if (!readRetryAt) return
    const timer = window.setTimeout(() => setReadRetryAt(0), Math.max(0, readRetryAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [readRetryAt])

  function clearRoster() {
    setAvailable(false)
    setChoice(previous => previous === 'new' ? previous : '')
    setOffered(undefined)
    setPreview(current => ({ ...current, claimedDisplayNames: [], unclaimedParticipants: [] }))
  }

  function showChangedRoster(reason: 'profile_unavailable' | 'preview_changed') {
    clearRoster()
    setMessage(reason === 'profile_unavailable'
      ? copy('Цей профіль уже зайнято. Перевір доступні профілі.', 'This profile is already taken. Check the available profiles.')
      : copy('Список людей змінився. Перевір свій вибір.', 'The participant list has changed. Check your selection.'))
  }

  async function refreshPreview(signal: AbortSignal) {
    const fresh = await guestSession.scoped(guest, actor => previewInvitation(actor, credential, signal), signal)
    if (fresh.room.id !== draft.preview.room.id) throw new ApiError(200, 'invalid_response')
    setPreview(fresh)
    setAvailable(true)
  }

  async function readPreview(group?: RosterGroup) {
    if (pendingRead.current || readRetryAt > Date.now()) return
    const request = new AbortController()
    pendingRead.current = request
    const { signal } = request
    setReading(group ?? 'refresh')
    setReadError(undefined)
    try {
      if (!group || 'roomId' in credential) {
        await refreshPreview(signal)
        return
      }
      const offset = group === 'claimed' ? preview.claimedDisplayNames.length : preview.unclaimedParticipants.length
      const { room, participantCount, claimedCount, rosterVersion } = preview
      try {
        const page = await guestSession.scoped(guest, actor => previewInvitationPage(actor, credential,
          { group, offset, participantCount, claimedCount, rosterVersion }, room, signal), signal)
        setPreview(appendInvitationPage(preview, page))
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'preview_changed') throw error
        showChangedRoster(error.code)
        await refreshPreview(signal)
      }
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof ApiError) {
        if (error.code === 'invitation_not_found' || error.code === 'profile_invitation_required') {
          reportFailure(apiMessage(error))
          return
        }
        if (error.status === 404 || error.status === 401 || error.code === 'identity_changed') clearRoster()
        if (error.status === 429) setReadRetryAt(error.retryAt ?? Date.now() + 60_000)
      }
      setReadError(error)
    } finally {
      pendingRead.current = null
      if (!signal.aborted) setReading(undefined)
    }
  }

  function writeMembership(actor: string, identity: JoinChoice) {
    if (identity === 'restore') {
      const { returning, rosterVersion } = preview
      if (!returning || rosterVersion === undefined) throw new ApiError(409, 'membership_changed')
      return restoreMembership(actor, credential, returning.membershipVersion, rosterVersion)
    }
    if ('roomId' in credential) throw new ApiError(409, 'membership_changed')
    return joinRoom(actor, credential, identity)
  }

  async function handleJoin(identity: JoinChoice) {
    if (pendingWrite.current || pendingRead.current || !available || reconciliation.blocked || readRetryAt > Date.now()) return
    const operation = new AbortController()
    pendingWrite.current = operation
    setWriting(true)
    setMessage('')
    setOffered(undefined)
    const sameRoute = reconciliation.routeScope()
    const sameGuest = guestSession.feedbackScope(guest)
    const current = () => sameRoute() && sameGuest() && !operation.signal.aborted
    try {
      const result = await guestSession.scoped(guest, actor => writeMembership(actor, identity), operation.signal)
      if (result.roomId !== preview.room.id) throw new ApiError(200, 'invalid_response')

      void queryClient.invalidateQueries({ queryKey: roomsKey(guest) })
      void queryClient.invalidateQueries({ queryKey: formerRoomsKey(guest) })
      if (identity === 'restore') queryClient.removeQueries({ queryKey: roomKey(guest, result.roomId) })
      if (current()) navigate(roomPath(result.roomId), true)
    } catch (error) {
      if (current()) await handleJoinFailure(error)
    } finally {
      pendingWrite.current = null
      if (!operation.signal.aborted) setWriting(false)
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
      showChangedRoster(error.code)
      await readPreview()
    }
    if (['membership_changed', 'roster_full', 'profile_creation_finalized', 'invitation_or_profile_not_found'].includes(error.code)) {
      await readPreview()
    }
    if (error.status === 404) clearRoster()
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
  const retryable = readError instanceof ApiError &&
    (readError.status === 0 || readError.status === 429 || readError.status >= 500 || readError.code === 'invalid_response')
  const showRefresh = !available && (retryable || reading === 'refresh' && !writing)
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
      <RouteFailure report={reportFailure} message={apiMessage(new ApiError(404, 'room_not_found'))} toastOnly="info" />
    </>
    return <>
      {background}
      <Sheet title={copy('Повернутися до кімнати', 'Return to room')} blurBackdrop onClose={() => navigate('/', true)} closingDisabled={writing}>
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
    <Sheet title={copy('Приєднатися до кімнати', 'Join a room')} blurBackdrop onClose={() => navigate('/', true)} closingDisabled={writing}>
      {(cancel) => <JoinPreview preview={preview} available={available} choice={choice}
        choose={(value) => { setChoice(value); setMessage('') }} offered={offered}
        blocked={blocked} loading={reading} submitting={writing}
        loadMore={(group) => void readPreview(group)} join={handleJoin} feedback={feedback} cancel={cancel} />}
    </Sheet>
  </>
}
