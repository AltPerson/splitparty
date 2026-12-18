import { useRef, useState } from 'react'
import { localizedInvitationUrl } from '../api'
import { CopyButton } from '../copy-button'
import { guestSession } from '../guest-session'
import { useApiCopy, useCopy, useLanguage } from '../language'
import { ShareQr } from '../share-qr'
import { Icon, Sheet } from '../ui'
import { issueProfileInvitation } from './api/room-invitation'

type InvitationState =
  | { status: 'closed' | 'ready' | 'issuing' }
  | { status: 'failed'; message: string }
  | { status: 'issued'; invitationUrl: string }

export function ProfileInvitationButton({ guest, roomId, profile }: {
  guest: string
  roomId: string
  profile: { id: string; displayName: string }
}) {
  const copy = useCopy()
  const language = useLanguage()
  const { apiMessage } = useApiCopy()
  const [state, setState] = useState<InvitationState>({ status: 'closed' })
  const submitLock = useRef(false)
  const busy = state.status === 'issuing'
  const url = state.status === 'issued' ? localizedInvitationUrl(state.invitationUrl, language) : undefined
  const label = copy(`Запросити · ${profile.displayName}`, `Invite · ${profile.displayName}`)

  async function issue() {
    if (submitLock.current) return
    submitLock.current = true
    setState({ status: 'issuing' })
    try {
      const { invitationUrl } = await guestSession.scoped(guest, actor =>
        issueProfileInvitation(actor, { roomId, participantId: profile.id }))
      setState({ status: 'issued', invitationUrl })
    } catch (failure) {
      setState({ status: 'failed', message: apiMessage(failure) })
    } finally {
      submitLock.current = false
    }
  }

  return <>
    <button className="icon-button profile-rename" type="button" aria-label={label} title={label}
      aria-haspopup="dialog" onClick={() => setState({ status: 'ready' })}><Icon name="link" size={18} /></button>
    {state.status !== 'closed' && <Sheet title={copy("Одноразове запрошення", "One-time invitation")} variant="compact"
      closingDisabled={busy} onClose={() => setState({ status: 'closed' })}>
      {() => <div className="form-stack">
        <strong><bdi>{profile.displayName}</bdi></strong>
        <p className="muted">{copy("Запрошення діє до першого вступу.", "This invitation can only be used once.")}</p>
        {url ? <>
          <ShareQr url={url} />
          <div className="invite-preview"><Icon name="link" /><code>{url}</code></div>
          <CopyButton value={url} label={copy("Скопіювати посилання", "Copy link")} target="посилання" guest={guest} primary />
        </> : <>
          <p className="muted">{copy("Нове посилання замінює попереднє для цього профілю.", "A new link replaces the previous link for this profile.")}</p>
          <button type="button" className="button primary" disabled={busy} aria-busy={busy || undefined} onClick={() => void issue()}>
            {copy("Створити посилання", "Create link")}
          </button>
        </>}
        {state.status === 'failed' && <p className="field-error" role="alert">{state.message}</p>}
      </div>}
    </Sheet>}
  </>
}
