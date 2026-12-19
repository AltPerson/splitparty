import { useEffect, useMemo, useState } from 'react'
import type { MouseEventHandler } from 'react'
import { ApiError } from './api'
import { useApiCopy, useCopy } from './language'

export function canRetryRead(error: unknown) {
  return !(error instanceof ApiError) || error.status === 0 || error.status >= 500 || error.code === 'invalid_response'
}

export function rateLimitDeadline(error: unknown) {
  if (error instanceof ApiError && error.status === 429) return error.retryAt ?? Date.now() + 60_000
}

export function useRateLimitDeadline(error: unknown) {
  return useMemo(() => rateLimitDeadline(error), [error])
}

export function useRetryPending(retryAt?: number) {
  const [elapsed, setElapsed] = useState<number>()
  useEffect(() => {
    if (retryAt === undefined) return
    const timer = window.setTimeout(() => setElapsed(retryAt), Math.max(0, retryAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [retryAt])
  return retryAt !== undefined && elapsed !== retryAt
}

export function QueryProblem({ error, retry, busy, announce = true, savedNotice }: {
  error: unknown; retry: MouseEventHandler<HTMLButtonElement>; busy?: boolean; announce?: boolean; savedNotice?: string
}) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const limitedUntil = useRateLimitDeadline(error)
  const waiting = useRetryPending(limitedUntil)
  return <div className="form-stack">
    {savedNotice ? <p className="field-error" role="status">{savedNotice}</p> :
      !busy && <p className="field-error" role={announce ? 'alert' : undefined}>{apiMessage(error)}</p>}
    {(limitedUntil !== undefined || canRetryRead(error)) && <button className="button soft" type="button" disabled={busy || waiting}
      aria-busy={busy || undefined} onClick={retry}>{copy("Спробувати ще раз", "Try again")}</button>}
  </div>
}

export type RouteRetry = true | 'session' | 'check-rooms' | (() => void)
export type ReportFailure = (message: string, retry?: RouteRetry, toastOnly?: 'error' | 'info', retryAt?: number) => void
export type LandingProblem = {
  message: string
  valid: () => boolean
  retry?: () => void
  retryAt?: number
  ownsSession?: boolean
  checkedRooms?: () => void
}

export function RouteFailure({ report, message, retry, toastOnly, retryAt }: {
  report: ReportFailure
  message: string
  retry?: RouteRetry
  toastOnly?: 'error' | 'info'
  retryAt?: number
}) {
  useEffect(() => { report(message, retry, toastOnly, retryAt) }, [report, message, retry, toastOnly, retryAt])
  return null
}
