import { useRef, useState } from 'react'
import { api, localizedInvitationUrl } from '../api'
import { CopyButton } from '../copy-button'
import { guestSession } from '../guest-session'
import { useApiCopy, useCopy, useLanguage } from '../language'
import { ShareQr } from '../share-qr'
import { Icon, Sheet } from '../ui'

export function ProfileInvitationButton({ guest, room, subject }: {
  guest: string; room: string; subject: { id: string; displayName: string }
}) {
  const copy = useCopy()
  const language = useLanguage()
  const { apiMessage } = useApiCopy()
  const [open, setOpen] = useState(false)
  const [invitationUrl, setInvitationUrl] = useState<string>()
  const url = invitationUrl && localizedInvitationUrl(invitationUrl, language)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)

  async function issue() {
    if (submitting.current) return
    submitting.current = true
    setBusy(true)
    setError('')
    try {
      const { invitationUrl } = await guestSession.scoped(guest, (actor) => api.issueProfileInvitation(actor, room, subject.id))
      setInvitationUrl(invitationUrl)
    } catch (failure) {
      setError(apiMessage(failure))
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  return <>
    <button className="icon-button profile-rename" type="button"
      aria-label={copy(`Запросити · ${subject.displayName}`, `Invite · ${subject.displayName}`)}
      title={copy(`Запросити · ${subject.displayName}`, `Invite · ${subject.displayName}`)}
      aria-haspopup="dialog" onClick={() => setOpen(true)}><Icon name="link" size={18} /></button>
    {open && <Sheet title={copy("Одноразове запрошення", "One-time invitation")} variant="compact" closingDisabled={busy}
      onClose={() => { setOpen(false); setInvitationUrl(undefined); setError('') }}>
      {() => <div className="form-stack">
        <strong><bdi>{subject.displayName}</bdi></strong>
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
        {error && <p className="field-error" role="alert">{error}</p>}
      </div>}
    </Sheet>}
  </>
}
