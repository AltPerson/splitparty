import { useEffect, useState } from 'react'
import { ApiError } from '../../api'
import { roomPath } from '../navigation'
import { openInvitation } from './JoinRoom'
import type { JoinDraft } from './JoinRoom'

export function useCodeEntry(pathname: string, currentGuest: string | null | undefined) {
  const [codeDraft, setCodeDraft] = useState<JoinDraft>()
  const [codeSessionLost, setCodeSessionLost] = useState(false)
  const staleCodeDraft = Boolean(codeDraft && currentGuest !== undefined && codeDraft.guest !== currentGuest)

  useEffect(() => { if (pathname !== '/' && pathname !== '/join') setCodeDraft(undefined) }, [pathname])

  useEffect(() => {
    if (!staleCodeDraft) return
    setCodeDraft(undefined)
    setCodeSessionLost(true)
  }, [staleCodeDraft])

  async function findRoom(code: string, signal: AbortSignal) {
    try {
      const { draft, member } = await openInvitation({ code }, signal)
      signal.throwIfAborted()
      if (member) return { href: roomPath(draft.preview.room.id) }
      setCodeSessionLost(false)
      setCodeDraft(draft)
      return { href: '/join' }
    } catch (error) {
      return {
        apiError: error,
        retryAt: error instanceof ApiError && error.status === 429 ? error.retryAt ?? Date.now() + 60_000 : undefined,
      }
    }
  }

  return { findRoom, codeDraft, codeSessionLost: staleCodeDraft || codeSessionLost, clearCodeDraft: () => setCodeDraft(undefined) }
}
