import { useEffect, useMemo } from 'react'
import { ApiError } from './api'

export function canRetryRead(error: unknown) {
  return !(error instanceof ApiError) || error.status === 0 || error.status >= 500 || error.code === 'invalid_response'
}

export function useRateLimitDeadline(error: unknown) {
  return useMemo(() => error instanceof ApiError && error.status === 429
    ? error.retryAt ?? Date.now() + 60_000 : undefined, [error])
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
