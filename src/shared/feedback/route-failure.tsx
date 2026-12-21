import { useEffect, useMemo, useState } from 'react'
import type { MouseEventHandler } from 'react'
import { ApiError, apiMessage } from '../../transport/api'
import type { ApiMessageLanguage } from '../../transport/api'
import { useApiCopy, useCopy } from '../../localization/language'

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

export type RouteProblem = {
  reason: string | { error: unknown }
  presentation?: 'error-toast' | 'info-toast'
  recovery?: 'route' | 'session' | 'check-rooms' | 'reopen-original-link' | (() => void)
  retryAt?: number
}

export function routeMessage({ reason, recovery }: RouteProblem, language: ApiMessageLanguage) {
  const guidance = recovery && recovery !== 'check-rooms' ? 'reason-only' : 'default'
  const message = typeof reason === 'string' ? reason : apiMessage(reason.error, language, guidance)
  if (recovery !== 'reopen-original-link') return message
  return message + (language === 'en'
    ? ' Open the original private link again.'
    : ' Відкрий початкове приватне посилання ще раз.')
}

export type ReportFailure = (problem: RouteProblem) => void
export type LandingProblem = {
  message: string
  valid: () => boolean
  retry?: () => void
  retryAt?: number
  ownsSession?: boolean
  checkedRooms?: () => void
}

export function RouteFailure({ report, reason, recovery, presentation, retryAt }: RouteProblem & { report: ReportFailure }) {
  useEffect(() => {
    report({ reason, recovery, presentation, retryAt })
  }, [report, reason, recovery, presentation, retryAt])
  return null
}
