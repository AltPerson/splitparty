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

type Recovery =
  | { kind: 'automatic' | 'manual' | 'required'; guest: string; current: () => boolean }
  | { kind: 'found'; room: Membership; current: () => boolean }

export function useEntryReconciliation(match: (room: Membership) => boolean, navigate: Navigate, linkedRoomId?: string) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const [recovery, setRecovery] = useState<Recovery>()
  const [note, setNote] = useState<{ text: string; current?: () => boolean }>()
  const [cooldown, setCooldown] = useState<{ at: number; message: string }>()
  const checkInFlight = useRef(false)
  const mounted = useMounted()

  function routeScope() {
    const href = location.href
    return () => mounted.current && location.href === href
  }

  useEffect(() => {
    if (!cooldown) return
    const timeout = window.setTimeout(() => {
      setCooldown(undefined)
      setNote({ text: cooldown.message })
    }, Math.max(0, cooldown.at - Date.now()))
    return () => window.clearTimeout(timeout)
  }, [cooldown])

  async function reconcile(guest: string, mode: 'manual' | 'automatic' = 'automatic') {
    const sameRoute = routeScope()
    const sameGuest = guestSession.feedbackScope(guest)
    const current = () => sameRoute() && sameGuest()
    if (checkInFlight.current || !current()) return
    checkInFlight.current = true
    setRecovery({ kind: mode, guest, current })
    // Only a successful read can release the requirement to check before another write.
    let next: Recovery | undefined = { kind: 'required', guest, current }
    try {
      const membership = (await readMemberships(guest)).find(match)
      if (!current()) return
      next = membership && { kind: 'found', room: membership, current }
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
      if (mounted.current) setRecovery(next)
    }
  }

  function limit(error: ApiError) {
    setCooldown({
      at: error.retryAt ?? Date.now() + 60_000,
      message: copy('Можеш спробувати ще раз.', 'You can try again.'),
    })
    setNote({ text: apiMessage(error) })
  }

  const visible = recovery?.current() ? recovery : undefined
  const link = visible?.kind === 'found' && visible.room.id !== linkedRoomId ? visible : undefined
  const retryCheck = visible?.kind === 'required' || visible?.kind === 'manual' ? visible : undefined
  const checking = recovery?.kind === 'automatic' || recovery?.kind === 'manual'
  const showNote = note && !checking && (note.current?.() ?? true)

  const followUp = <>
    {showNote && <p role="status">{note.text}</p>}
    {link && <OpenRoomLink room={link.room} navigate={navigate} current={link.current} className="button soft" />}
    {retryCheck && <button className="button soft" type="button" disabled={checking}
      aria-busy={checking || undefined} onClick={() => {
        if (retryCheck.current()) void reconcile(retryCheck.guest, 'manual')
      }}>
      {copy('Перевірити мої кімнати', 'Check my rooms')}
    </button>}
  </>

  return {
    reconcile,
    limit,
    routeScope,
    showExisting: (room: Membership, current: () => boolean) => setRecovery({ kind: 'found', room, current }),
    blocked: Boolean(visible || cooldown),
    followUp,
  }
}
