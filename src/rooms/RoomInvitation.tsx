import { useEffect, useState } from 'react'
import { guestSession } from '../identity/guest-session'
import { formatRoomCode, normalizeRoomCode } from '../../domain/room-codes'
import { useCopy, useLanguage } from '../localization/language'
import { localizedInvitationUrl } from '../transport/api'
import { Icon } from '../shared/ui/Icon'
import { CopyButton } from '../shared/sharing/CopyButton'
import { ShareQr } from '../shared/sharing/ShareQr'
import { QueryProblem } from '../shared/feedback/route-failure'
import { readRoomInvitation } from './api/room-invitation'
import type { Invitation } from './api/room-invitation'

type InvitationState =
  | { status: 'loading' }
  | { status: 'ready'; invitation: Invitation }
  | { status: 'failed' | 'retrying'; error: unknown }

export function RoomInvitation({ guest, roomId }: { guest: string; roomId: string }) {
  const copy = useCopy()
  const [state, setState] = useState<InvitationState>({ status: 'loading' })
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let pending: AbortController | undefined

    function hideCredentials() {
      // Keep any error and its retry deadline until a fresh read succeeds.
      setState(current => current.status === 'ready' ? { status: 'loading' } : current)
    }

    async function load() {
      if (pending || document.visibilityState === 'hidden') return
      const request = new AbortController()
      const { signal } = request
      pending = request
      hideCredentials()
      try {
        const invitation = await guestSession.scoped(guest, actor => readRoomInvitation(actor, roomId, signal), signal)
        if (!signal.aborted) setState({ status: 'ready', invitation })
      } catch (error) {
        if (!signal.aborted) setState({ status: 'failed', error })
      } finally {
        if (pending === request) pending = undefined
      }
    }

    function onVisibilityChange() {
      if (document.visibilityState !== 'hidden') return void load()
      pending?.abort()
      pending = undefined
      hideCredentials()
    }

    void load()
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('focus', load)
    window.addEventListener('online', load)
    return () => {
      pending?.abort()
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('focus', load)
      window.removeEventListener('online', load)
    }
  }, [attempt, guest, roomId])

  if (state.status === 'ready') {
    const { joinCode, invitationUrl } = state.invitation
    return <InvitationContent guest={guest} code={joinCode} href={invitationUrl} />
  }
  if (state.status === 'loading') {
    return <p role="status">{copy("Завантажуємо запрошення…", "Loading invitation…")}</p>
  }

  const retry = () => {
    setState({ status: 'retrying', error: state.error })
    setAttempt(value => value + 1)
  }
  return <QueryProblem error={state.error} busy={state.status === 'retrying'} retry={retry} />
}

function InvitationContent({ code, href, guest }: { code: string; href: string; guest: string }) {
  const copy = useCopy()
  const language = useLanguage()
  const canonical = normalizeRoomCode(code)
  const formatted = canonical ? formatRoomCode(canonical) : code
  const url = localizedInvitationUrl(href, language)

  return <div className="form-stack">
    <ShareQr url={url} />
    <div className="invite-code"><span>{copy("Код кімнати", "Room code")}</span><code>{formatted}</code></div>
    <div className="invite-preview"><Icon name="link" /><code>{url}</code></div>
    <div className="invite-copy-actions">
      <CopyButton value={formatted} label={copy("Скопіювати код", "Copy code")} target="код" guest={guest} primary />
      <CopyButton value={url} label={copy("Скопіювати посилання", "Copy link")} target="посилання" guest={guest} />
    </div>
  </div>
}
