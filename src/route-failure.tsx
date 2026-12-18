import { useEffect } from 'react'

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
