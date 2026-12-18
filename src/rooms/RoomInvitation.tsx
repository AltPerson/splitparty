import { useEffect, useState } from 'react'
import { api } from '../api'
import type { Invitation } from '../api'
import { guestSession } from '../guest-session'
import { useCopy } from '../language'
import { InvitationContent } from '../room-entry'
import { QueryProblem } from '../route-failure'

export function RoomInvitation({ guest, id }: { guest: string; id: string }) {
  const copy = useCopy()
  const [invitation, setInvitation] = useState<Invitation>()
  const [error, setError] = useState<unknown>()
  const [attempt, setAttempt] = useState(0)
  const [retrying, setRetrying] = useState(false)
  useEffect(() => {
    let pending: AbortController | undefined
    function load() {
      if (pending || document.visibilityState === 'hidden') return
      const request = new AbortController()
      pending = request
      setInvitation(undefined)
      void guestSession.scoped(guest, (actor) => api.invitation(actor, id, request.signal), request.signal)
        .then((result) => { if (!request.signal.aborted) { setInvitation(result); setError(undefined) } })
        .catch((failure) => { if (!request.signal.aborted) setError(failure) })
        .finally(() => {
          if (pending === request) pending = undefined
          if (!request.signal.aborted) setRetrying(false)
        })
    }
    function visibility() {
      if (document.visibilityState === 'hidden') {
        pending?.abort()
        pending = undefined
        setInvitation(undefined)
      } else load()
    }
    load()
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('focus', load)
    window.addEventListener('online', load)
    return () => {
      pending?.abort()
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('focus', load)
      window.removeEventListener('online', load)
    }
  }, [attempt, guest, id])
  if (error != null) return <QueryProblem error={error} busy={retrying}
    retry={() => { setRetrying(true); setAttempt((value) => value + 1) }} />
  return invitation ? <InvitationContent guest={guest} code={invitation.joinCode} href={invitation.invitationUrl} /> :
    <p role="status">{copy("Завантажуємо запрошення…", "Loading invitation…")}</p>
}
