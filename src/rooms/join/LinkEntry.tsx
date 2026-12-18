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

export function LinkEntry({ token, returnRoomId, navigate, currentGuest, background, reportFailure }: {
  token?: string; returnRoomId?: string; navigate: Navigate; currentGuest: string | null | undefined; background: ReactNode; reportFailure: ReportFailure
}) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const [draft, setDraft] = useState<JoinDraft>()
  const [error, setError] = useState<unknown>()
  const limitedUntil = useRateLimitDeadline(error)
  const valid = returnRoomId !== undefined ? isId(returnRoomId) : invitationTokenPattern.test(token ?? '')
  useEffect(() => {
    if (!valid) return
    const request = new AbortController()
    // Let a discarded setup finish cleanup before it can start shared guest initialization.
    void Promise.resolve().then(() => {
      request.signal.throwIfAborted()
      return openInvitation(returnRoomId === undefined ? { token: token ?? '' } : { roomId: returnRoomId }, request.signal)
    }).then(({ draft, member }) => {
      if (request.signal.aborted) return
      if (member) navigate(roomPath(draft.preview.room.id), true)
      else setDraft(draft)
    }).catch((failure) => {
      if (!request.signal.aborted) setError(failure)
    })
    return () => request.abort()
  }, [navigate, token, returnRoomId, valid])
  const lost = Boolean(draft && currentGuest !== undefined && draft.guest !== currentGuest)
  const showLoadingPrompt = useLoadingPromptDelay(valid && !draft && !error)
  useEffect(() => {
    if (!lost) return
    setDraft(undefined)
    setError(identityChanged)
  }, [lost])

  if (draft && !lost) return <JoinRoom draft={draft} navigate={navigate} background={background} reportFailure={reportFailure} />
  if (!valid || error || lost) {
    const sessionFailed = queryClient.getQueryState(guestSession.options.queryKey)?.error === error
    const retry = sessionFailed ? 'session' : true
    return <>
      {background}
      <RouteFailure report={reportFailure} message={!valid ? copy("Відкрий повне запрошення або введи код кімнати на головній.", "Open the full invitation or enter the room code on the homepage.") :
        apiMessage(lost ? identityChanged : error)} retry={valid && !lost && (limitedUntil !== undefined || canRetryRead(error)) ? retry : undefined}
        retryAt={limitedUntil} />
    </>
  }
  return <>
    <div inert>{background}</div>
    {showLoadingPrompt
      ? <LoadingPrompt title={returnRoomId ? copy("Повернення до кімнати", "Returning to room") : copy("Запрошення до кімнати", "Room invitation")} status={copy("Шукаємо кімнату…", "Looking for the room…")} icon={returnRoomId ? "enter" : "link"} cancel={() => navigate('/', true)} />
      : <p className="sr-only" role="status">{copy("Шукаємо кімнату…", "Looking for the room…")}</p>}
  </>
}
