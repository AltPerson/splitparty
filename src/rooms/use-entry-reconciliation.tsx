import { useEffect, useRef, useState } from 'react'
import type { ApiError, Membership } from '../api'
import { guestSession } from '../guest-session'
import { useApiCopy, useCopy } from '../language'
import { useMounted } from '../use-mounted'
import { readMemberships } from './memberships'
import { roomPath } from './navigation'
import type { Navigate } from './navigation'

export function OpenRoomLink({ room, navigate, current, className }: {
  room: Membership
  navigate: Navigate
  current?: () => boolean
  className?: string
}) {
  const copy = useCopy()
  const path = roomPath(room.id)
  return <a className={className} href={path} onClick={event => {
    event.preventDefault()
    if (!current || current()) navigate(path, true)
  }}>{copy('Відкрити кімнату ·', 'Open room ·')} {room.name}</a>
}

export function useEntryReconciliation(match: (room: Membership) => boolean, navigate: Navigate, linkedRoomId?: string) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const [mustCheck, setMustCheck] = useState<{ guest: string; current: () => boolean }>()
  const [checking, setChecking] = useState<'manual' | 'automatic'>()
  const [found, setFound] = useState<{ room: Membership; current: () => boolean }>()
  const [note, setNote] = useState<{ text: string; current?: () => boolean }>()
  const [retry, setRetry] = useState<{ at: number; message: string }>()
  const checkInFlight = useRef(false)
  const mounted = useMounted()

  function routeScope() {
    const href = location.href
    return () => mounted.current && location.href === href
  }

  useEffect(() => {
    if (!retry) return
    const timeout = window.setTimeout(() => {
      setRetry(undefined)
      setNote({ text: retry.message })
    }, Math.max(0, retry.at - Date.now()))
    return () => window.clearTimeout(timeout)
  }, [retry])

  async function reconcile(guest: string, mode: 'manual' | 'automatic' = 'automatic') {
    const sameRoute = routeScope()
    const sameGuest = guestSession.feedbackScope(guest)
    const current = () => sameRoute() && sameGuest()
    if (checkInFlight.current || !current()) return
    checkInFlight.current = true
    setChecking(mode)
    setMustCheck({ guest, current })
    try {
      const membership = (await readMemberships(guest)).find(match)
      if (!current()) return
      setFound(membership && { room: membership, current })
      setMustCheck(undefined)
      setNote(membership ? undefined : {
        current,
        text: copy('Кімнати немає у твоєму списку. Можеш спробувати ще раз.', 'The room isn’t in your list. You can try again.'),
      })
    } catch {
      if (current()) setNote({
        current,
        text: copy('Не вдалося перевірити список кімнат. Перевір його перед повторною спробою.',
          'Could not check your room list. Check it before trying again.'),
      })
    } finally {
      checkInFlight.current = false
      if (mounted.current) setChecking(undefined)
    }
  }

  function limit(error: ApiError) {
    setRetry({
      at: error.retryAt ?? Date.now() + 60_000,
      message: copy('Можеш спробувати ще раз.', 'You can try again.'),
    })
    setNote({ text: apiMessage(error) })
  }

  const visibleMatch = found?.current() ? found : undefined
  const pendingCheck = mustCheck?.current() ? mustCheck : undefined
  const showNote = note && !checking && (note.current?.() ?? true)
  const showLink = visibleMatch && visibleMatch.room.id !== linkedRoomId
  const showRetry = pendingCheck && checking !== 'automatic'

  const followUp = <>
    {showNote && <p role="status">{note.text}</p>}
    {showLink && <OpenRoomLink room={visibleMatch.room} navigate={navigate} current={visibleMatch.current} className="button soft" />}
    {showRetry && <button className="button soft" type="button" disabled={Boolean(checking)}
      aria-busy={checking === 'manual' || undefined} onClick={() => {
        if (pendingCheck.current()) void reconcile(pendingCheck.guest, 'manual')
      }}>
      {copy('Перевірити мої кімнати', 'Check my rooms')}
    </button>}
  </>

  return {
    reconcile,
    limit,
    routeScope,
    showExisting: (room: Membership, current: () => boolean) => setFound({ room, current }),
    blocked: Boolean(pendingCheck || visibleMatch || retry),
    followUp,
  }
}
