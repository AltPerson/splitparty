import { useEffect, useRef, useState } from 'react'
import type { InvitationPage } from '../../../domain/invitation-preview'
import { ApiError } from '../../transport/api'
import { guestSession } from '../../identity/guest-session'
import type { ReportFailure } from '../../shared/feedback/route-failure'
import { appendInvitationPage, loadInvitationPage, previewInvitation } from '../api/join-room'
import type { InvitationPreview, ReturnTarget } from '../api/join-room'

export type JoinDraft = { credential: ReturnTarget; preview: InvitationPreview; guest: string }
type RosterGroup = InvitationPage['group']

export function useInvitationRoster(draft: JoinDraft, reportFailure: ReportFailure, resetChoice: () => void,
  reportChange: (reason: 'profile_unavailable' | 'preview_changed') => void) {
  const { credential, guest } = draft
  const [preview, setPreview] = useState(draft.preview)
  const [available, setAvailable] = useState(true)
  const [readError, setReadError] = useState<unknown>()
  const [readRetryAt, setReadRetryAt] = useState(0)
  const [reading, setReading] = useState<RosterGroup | 'refresh'>()
  const pendingRead = useRef<AbortController | null>(null)

  useEffect(() => () => {
    pendingRead.current?.abort()
  }, [])

  useEffect(() => {
    if (!readRetryAt) return
    const timer = window.setTimeout(() => setReadRetryAt(0), Math.max(0, readRetryAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [readRetryAt])

  function clearRoster() {
    setAvailable(false)
    resetChoice()
    setPreview(current => ({ ...current, claimedDisplayNames: [], unclaimedParticipants: [] }))
  }

  async function refreshPreview(signal: AbortSignal) {
    const fresh = await guestSession.scoped(guest, actor => previewInvitation(actor, credential, signal), signal)
    if (fresh.room.id !== draft.preview.room.id) throw new ApiError(200, 'invalid_response')
    setPreview(fresh)
    setAvailable(true)
  }

  async function readPreview(group?: RosterGroup) {
    if (pendingRead.current || readRetryAt > Date.now()) return
    const request = new AbortController()
    pendingRead.current = request
    const { signal } = request
    setReading(group ?? 'refresh')
    setReadError(undefined)
    try {
      if (!group || 'roomId' in credential) {
        await refreshPreview(signal)
        return
      }
      try {
        const page = await guestSession.scoped(guest, actor =>
          loadInvitationPage({ guest: actor, credential, preview, group, signal }), signal)
        setPreview(appendInvitationPage(preview, page))
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'preview_changed') throw error
        clearRoster()
        reportChange(error.code)
        await refreshPreview(signal)
      }
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof ApiError) {
        if (error.code === 'invitation_not_found' || error.code === 'profile_invitation_required') {
          reportFailure({ reason: { error } })
          return
        }
        if (error.status === 404 || error.status === 401 || error.code === 'identity_changed') clearRoster()
        if (error.status === 429) setReadRetryAt(error.retryAt ?? Date.now() + 60_000)
      }
      setReadError(error)
    } finally {
      pendingRead.current = null
      if (!signal.aborted) setReading(undefined)
    }
  }

  function canSubmit() {
    return available && !pendingRead.current && readRetryAt <= Date.now()
  }

  const retryable = readError instanceof ApiError &&
    (readError.status === 0 || readError.status === 429 || readError.status >= 500 || readError.code === 'invalid_response')
  return { preview, available, reading, readError, readRetryAt, retryable, readPreview, clearRoster, canSubmit }
}
