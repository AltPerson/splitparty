import { useLayoutEffect, useRef, useState } from 'react'
import { ApiError } from '../transport/api'
import { identityApi } from '../identity/identity-api'
import { guestSession } from '../identity/guest-session'
import type { AccessCredential } from '../identity/identity-api'
import type { AccessState } from '../../domain/profile-access'

const interval = 5_000
const minimumWakeSpacing = 1_000

export function useRecoverySessionStatus(guest: string, credential: AccessCredential | undefined,
  onLost: () => void, onTerminal: (state: Exclude<AccessState, 'pending'> | 'unavailable') => void) {
  const [uncertain, setUncertain] = useState(false)
  const stop = useRef<() => void>(() => {})
  const notify = useRef(onLost)
  const reportTerminal = useRef(onTerminal)
  useLayoutEffect(() => {
    notify.current = onLost
    reportTerminal.current = onTerminal
  }, [onLost, onTerminal])

  useLayoutEffect(() => {
    setUncertain(false)
    if (!credential) return
    const { purpose, credentialId } = credential
    const deadline = credential.expiresAt * 1000
    let stopped = false
    let timer: number | undefined
    let pending: AbortController | undefined
    let nextAt = 0
    let lastStart = -Infinity
    let backoffUntil = 0
    let failures = 0

    function eligible() {
      return !stopped && Date.now() < deadline && document.visibilityState === 'visible' && navigator.onLine
    }
    function cancel() {
      stopped = true
      window.clearTimeout(timer)
      pending?.abort()
    }
    stop.current = cancel

    function schedule() {
      window.clearTimeout(timer)
      if (!eligible() || pending) return
      const due = Math.max(nextAt, lastStart + minimumWakeSpacing, backoffUntil)
      if (due < deadline) timer = window.setTimeout(() => void check(), Math.min(2_147_483_647, Math.max(0, due - Date.now())))
    }

    async function check() {
      if (!eligible() || pending) return
      if (Date.now() < Math.max(nextAt, lastStart + minimumWakeSpacing, backoffUntil)) { schedule(); return }
      const attempt = new AbortController()
      pending = attempt
      lastStart = Date.now()
      const current = () => eligible() && !attempt.signal.aborted
      try {
        const state = await guestSession.scoped(guest, async (actor) => {
          if (purpose === 'connect') return (await identityApi.accessStatus(actor, credentialId, attempt.signal)).state
          await identityApi.sessionStatus(actor, attempt.signal)
          return 'pending' as const
        }, attempt.signal, {
          isCurrent: current,
          onInvalidated: () => { cancel(); notify.current() },
        })
        if (current()) {
          if (state !== 'pending') {
            cancel()
            reportTerminal.current(state)
            return
          }
          failures = 0
          backoffUntil = 0
          nextAt = Date.now() + interval
          setUncertain(false)
        }
      } catch (error) {
        if (current()) {
          if (purpose === 'connect' && error instanceof ApiError &&
            error.status === 404 && error.code === 'credential_unavailable') {
            cancel()
            reportTerminal.current('unavailable')
            return
          }
          const retryAt = error instanceof ApiError ? error.retryAt ?? 0 : 0
          const delay = Math.min(30_000, interval * 2 ** Math.min(failures++, 3))
          backoffUntil = Math.max(Date.now() + delay, retryAt)
          setUncertain(true)
        }
      } finally {
        pending = undefined
        schedule()
      }
    }

    function wake() {
      if (!eligible()) {
        window.clearTimeout(timer)
        pending?.abort()
        return
      }
      if (pending && !pending.signal.aborted) return
      nextAt = Date.now()
      schedule()
    }

    for (const event of ['focus', 'pageshow', 'online', 'offline']) window.addEventListener(event, wake)
    document.addEventListener('visibilitychange', wake)
    wake()
    return () => {
      cancel()
      for (const event of ['focus', 'pageshow', 'online', 'offline']) window.removeEventListener(event, wake)
      document.removeEventListener('visibilitychange', wake)
    }
  }, [guest, credential])

  return { uncertain, stop: () => stop.current() }
}
