import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { invitationTokenPattern, isId } from '../../api'
import { guestSession, identityChanged, queryClient } from '../../guest-session'
import { useApiCopy, useCopy } from '../../language'
import { canRetryRead, RouteFailure, useRateLimitDeadline } from '../../route-failure'
import type { ReportFailure } from '../../route-failure'
import { LoadingPrompt, useLoadingPromptDelay } from '../../ui'
import { roomPath } from '../navigation'
import type { Navigate } from '../navigation'
import { JoinRoom, openInvitation } from './JoinRoom'
import type { JoinDraft } from './JoinRoom'

type LinkEntryProps = {
  navigate: Navigate
  currentGuest: string | null | undefined
  background: ReactNode
  reportFailure: ReportFailure
} & ({ token: string; returnRoomId?: never } | { returnRoomId: string; token?: never })

type PreviewState =
  | { status: 'loading' }
  | { status: 'ready'; draft: JoinDraft }
  | { status: 'failed'; error: unknown }

function previewRetry(error: unknown, limitedUntil?: number) {
  if (limitedUntil === undefined && !canRetryRead(error)) return undefined
  const session = queryClient.getQueryState(guestSession.options.queryKey)
  return session?.error === error ? 'session' : true
}

export function LinkEntry({ token, returnRoomId, navigate, currentGuest, background, reportFailure }: LinkEntryProps) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const [preview, setPreview] = useState<PreviewState>({ status: 'loading' })
  const returning = returnRoomId !== undefined
  const valid = returning ? isId(returnRoomId) : invitationTokenPattern.test(token)

  useEffect(() => {
    if (!valid) return
    const request = new AbortController()
    // Let a discarded setup finish cleanup before it can start shared guest initialization.
    void Promise.resolve().then(() => {
      request.signal.throwIfAborted()
      const credential = returnRoomId === undefined ? { token } : { roomId: returnRoomId }
      return openInvitation(credential, request.signal)
    }).then(({ draft, member }) => {
      if (request.signal.aborted) return
      if (member) navigate(roomPath(draft.preview.room.id), true)
      else setPreview({ status: 'ready', draft })
    }).catch(error => {
      if (!request.signal.aborted) setPreview({ status: 'failed', error })
    })
    return () => request.abort()
  }, [navigate, token, returnRoomId, valid])

  const guestChanged = preview.status === 'ready' && currentGuest !== undefined && preview.draft.guest !== currentGuest
  useEffect(() => {
    if (guestChanged) setPreview({ status: 'failed', error: identityChanged })
  }, [guestChanged])

  const limitedUntil = useRateLimitDeadline(preview.status === 'failed' ? preview.error : undefined)
  const showLoadingPrompt = useLoadingPromptDelay(valid && preview.status === 'loading')

  if (preview.status === 'ready' && !guestChanged) {
    return <JoinRoom draft={preview.draft} navigate={navigate} background={background} reportFailure={reportFailure} />
  }
  if (!valid || guestChanged || preview.status === 'failed') {
    const error = preview.status === 'failed' ? preview.error : identityChanged
    const message = valid ? apiMessage(error) :
      copy("Відкрий повне запрошення або введи код кімнати на головній.", "Open the full invitation or enter the room code on the homepage.")
    const retry = valid && !guestChanged ? previewRetry(error, limitedUntil) : undefined
    return <>
      {background}
      <RouteFailure report={reportFailure} message={message} retry={retry} retryAt={limitedUntil} />
    </>
  }

  const title = returning ? copy("Повернення до кімнати", "Returning to room") : copy("Запрошення до кімнати", "Room invitation")
  const status = copy("Шукаємо кімнату…", "Looking for the room…")
  return <>
    <div inert>{background}</div>
    {showLoadingPrompt
      ? <LoadingPrompt title={title} status={status} icon={returning ? "enter" : "link"} cancel={() => navigate('/', true)} />
      : <p className="sr-only" role="status">{status}</p>}
  </>
}
