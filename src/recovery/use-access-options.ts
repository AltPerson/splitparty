import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { AccessPurpose } from '../../domain/profile-access'
import { guestSession } from '../identity/guest-session'
import { identityApi, type AccessOptions } from '../identity/identity-api'
import { rateLimitDeadline } from '../shared/feedback/route-failure'

type Capacity =
  | { status: 'checking' | 'retrying' | 'failed' }
  | { status: 'ready'; options: AccessOptions }

type AccessChooser = {
  guest: string
  choosing: boolean
  setNow: (time: number) => void
}

export function useAccessOptions({ guest, choosing, setNow }: AccessChooser) {
  const [capacity, setCapacity] = useState<Capacity>({ status: 'checking' })
  const [nextIssue, setNextIssue] = useState<Record<AccessPurpose, number>>({ connect: 0, transfer: 0 })
  const pending = useRef<AbortController | undefined>(undefined)
  const retryAt = useRef(0)

  const cancel = useCallback(() => {
    pending.current?.abort()
    pending.current = undefined
    setCapacity((current) => current.status === 'retrying' ? { status: 'checking' } : current)
  }, [])

  const refresh = useCallback(async (reason: 'automatic' | 'retry' = 'automatic') => {
    if (pending.current || document.visibilityState !== 'visible' || !navigator.onLine) return
    // After a 429 only an explicit retry can resume reads, even after the deadline.
    if (retryAt.current > 0 && (reason !== 'retry' || Date.now() < retryAt.current)) return

    const request = new AbortController()
    pending.current = request
    retryAt.current = 0
    setCapacity({ status: reason === 'retry' ? 'retrying' : 'checking' })
    try {
      const options = await guestSession.scoped(guest,
        (actor) => identityApi.accessOptions(actor, request.signal), request.signal)
      if (request.signal.aborted) return
      const time = Date.now()
      setNow(time)
      setCapacity({ status: 'ready', options })
      // A fresh snapshot must not restart a running link countdown.
      setNextIssue((current) => ({
        connect: current.connect > time ? current.connect : time + options.retryAfter.connect * 1000,
        transfer: current.transfer > time ? current.transfer : time + options.retryAfter.transfer * 1000,
      }))
    } catch (error) {
      if (request.signal.aborted) return
      const deadline = rateLimitDeadline(error)
      if (deadline !== undefined) {
        setNow(Date.now())
        retryAt.current = deadline
      }
      setCapacity({ status: 'failed' })
    } finally {
      if (pending.current === request) pending.current = undefined
    }
  }, [guest, setNow])

  useLayoutEffect(() => {
    if (!choosing) return
    function refreshVisible() {
      if (document.visibilityState === 'visible' && navigator.onLine) {
        void refresh()
        return
      }
      cancel()
      setCapacity({ status: retryAt.current > 0 || !navigator.onLine ? 'failed' : 'checking' })
    }
    refreshVisible()
    window.addEventListener('focus', refreshVisible)
    window.addEventListener('online', refreshVisible)
    window.addEventListener('offline', refreshVisible)
    document.addEventListener('visibilitychange', refreshVisible)
    return () => {
      cancel()
      window.removeEventListener('focus', refreshVisible)
      window.removeEventListener('online', refreshVisible)
      window.removeEventListener('offline', refreshVisible)
      document.removeEventListener('visibilitychange', refreshVisible)
    }
  }, [cancel, choosing, refresh])

  // A consumed link or failed issuance can also start a read outside the chooser.
  useEffect(() => cancel, [cancel, guest])

  function discardSnapshot() {
    cancel()
    // Returning from a link clears the snapshot but keeps a refused read visible.
    setCapacity((current) => current.status === 'failed' ? current : { status: 'checking' })
  }

  function deferIssue(purpose: AccessPurpose, until: number) {
    setNextIssue((current) => ({ ...current, [purpose]: until }))
  }

  const options = capacity.status === 'ready' ? capacity.options : undefined
  const atLimit = options && options.activeSessions >= options.maxActiveSessions
  return {
    status: capacity.status, options, atLimit, retryAt: retryAt.current,
    nextIssue, deferIssue, refresh, cancel, discardSnapshot,
    canConnect: () => !pending.current && !!options && !atLimit,
  }
}
