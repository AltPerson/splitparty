import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { profileInvitationPrefix } from '../../../domain/invitation-preview'
import { identityChanged } from '../../guest-session'
import { useApiCopy, useCopy } from '../../language'
import { rateLimitDeadline, RouteFailure } from '../../route-failure'
import type { ReportFailure } from '../../route-failure'
import { roomPath } from '../navigation'
import type { Navigate } from '../navigation'
import { JoinRoom, openInvitation } from './JoinRoom'
import type { JoinDraft } from './JoinRoom'
import { LinkEntry } from './LinkEntry'
import { ProfileInvitationEntry } from './ProfileInvitationEntry'

type CodeEntry = JoinDraft | 'identity-changed' | undefined

// Keep the code out of the URL while supporting Back and Forward between home and /join.
export function useCodeEntry({ pathname, currentGuest, verifiedGuest }: {
  pathname: string
  currentGuest: string | null | undefined
  verifiedGuest: string | null | undefined
}) {
  const [entry, setEntry] = useState<CodeEntry>()
  const draft = entry === 'identity-changed' ? undefined : entry
  const guestChanged = draft !== undefined && currentGuest !== undefined && draft.guest !== currentGuest

  function clearCodeDraft() {
    setEntry(previous => previous === 'identity-changed' ? previous : undefined)
  }

  useEffect(() => {
    if (guestChanged) setEntry('identity-changed')
    else if (pathname !== '/' && pathname !== '/join') clearCodeDraft()
  }, [guestChanged, pathname])

  async function findRoom(code: string, signal: AbortSignal) {
    try {
      const { draft, member } = await openInvitation({ code }, signal)
      signal.throwIfAborted()
      if (member) return { href: roomPath(draft.preview.room.id) }
      setEntry(draft)
      return { href: '/join' }
    } catch (error) {
      return { apiError: error, retryAt: rateLimitDeadline(error) }
    }
  }

  // Hide stale data on the first render, before the effect discards the credential.
  const verifiedDraft = draft?.guest === verifiedGuest ? draft : undefined
  const codeEntry: CodeEntry = guestChanged || entry === 'identity-changed' ? 'identity-changed' : verifiedDraft
  return { findRoom, codeEntry, clearCodeDraft }
}

export function JoinEntry({ hash, codeEntry, currentGuest, ...shared }: {
  hash: string
  codeEntry: CodeEntry
  currentGuest: string | null | undefined
  navigate: Navigate
  background: ReactNode
  reportFailure: ReportFailure
}) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  if (hash.startsWith('#' + profileInvitationPrefix)) {
    return <ProfileInvitationEntry key={hash} token={hash.slice(1 + profileInvitationPrefix.length)}
      currentGuest={currentGuest} {...shared} />
  }
  if (hash) return <LinkEntry key={hash} token={hash.slice(1)} currentGuest={currentGuest} {...shared} />
  if (codeEntry === 'identity-changed') {
    return <RouteFailure report={shared.reportFailure} message={apiMessage(identityChanged)} />
  }
  if (!codeEntry) {
    return <RouteFailure report={shared.reportFailure} message={copy('Відкрий запрошення або введи код кімнати на головній.',
      'Open an invitation or enter the room code on the homepage.')} />
  }
  return <JoinRoom key={codeEntry.preview.room.id} draft={codeEntry} {...shared} />
}
