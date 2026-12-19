import { useEffect, useId, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { formatRoomCode, normalizeRoomCode } from '../domain/room-codes'
import { art } from './demo'
import { participantCount } from './participant-count'
import { Icon } from './ui'
import { ShareQr } from './share-qr'
import { CopyButton } from './copy-button'
import { useApiCopy, useCopy, useLanguage } from './language'
import { localizedInvitationUrl } from './api'

type EntryFailure = ({ error: string } | { apiError: unknown }) & { retryAt?: number }
type EntryAttempt = { href: string } | EntryFailure

export function Landing({ findRoom, navigate, memberships, creationUnavailable, creationLimits, canCreate = true }: {
  findRoom: (code: string, signal: AbortSignal) => EntryAttempt | Promise<EntryAttempt>
  navigate?: (href: string) => void
  memberships?: ReactNode
  creationUnavailable?: { label: string; description: string }
  creationLimits?: ReactNode
  canCreate?: boolean
}) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const [loading, setLoading] = useState(false)
  const [failure, setFailure] = useState<EntryFailure | 'invalid-code'>()
  const error = failure === 'invalid-code'
    ? copy('Введи код із 8 символів, як у прикладі.', 'Enter an 8-character code, as shown in the example.')
    : failure && ('apiError' in failure ? apiMessage(failure.apiError) : failure.error)
  const input = useRef<HTMLInputElement>(null)
  const pending = useRef<AbortController | null>(null)
  const [retryAt, setRetryAt] = useState(0)
  const creationReasonId = useId()
  const demo = !navigate

  useEffect(() => () => pending.current?.abort(), [])
  useEffect(() => {
    if (!retryAt) return
    const timer = window.setTimeout(() => { setRetryAt(0); setFailure(undefined) }, Math.max(0, retryAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [retryAt])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (pending.current || Date.now() < retryAt) return
    const code = normalizeRoomCode(input.current?.value)
    if (!code) {
      setFailure('invalid-code')
      input.current?.focus()
      return
    }
    setFailure(undefined)
    setLoading(true)
    const request = new AbortController()
    pending.current = request
    try {
      if (demo) await new Promise<void>((resolve) => window.setTimeout(resolve, 200))
      if (request.signal.aborted) return
      const result = await findRoom(code, request.signal)
      if (request.signal.aborted) return
      if ('href' in result) {
        if (navigate) navigate(result.href)
        else window.location.hash = result.href
      } else {
        setFailure(result)
        setRetryAt(result.retryAt ?? 0)
      }
    } finally {
      pending.current = null
      if (!request.signal.aborted) setLoading(false)
    }
  }

  return <main className="workspace entry room-landing" id="main" tabIndex={-1}>
    <img src={art.welcome} width="1152" height="648" alt="" />
    <header className="landing-intro">
      <h1 tabIndex={-1}>{copy('Спільні витрати', 'Shared expenses')}{' '}
        <span>{copy('з друзями', 'with friends')}</span>
      </h1>
      <p>{copy('Додавай витрати й дізнавайся, хто кому має переказати.', 'Add shared expenses and see who owes whom.')}</p>
    </header>
    {memberships}
    {canCreate && creationLimits}
    <section className="surface panel form-stack room-entry-actions" aria-label={copy('Вхід до кімнати', 'Room entry')}>
      {canCreate && <>
        {creationUnavailable ? <>
          <button className="button primary room-create-blocked" type="button" disabled aria-describedby={creationReasonId}>
            <Icon name="lock" size={16} /> {creationUnavailable.label}
          </button>
          <p className="sr-only" id={creationReasonId} role="status">{creationUnavailable.description}</p>
        </> : <a className="button primary" href={demo ? '#walkthrough/start' : '/create'}
          aria-haspopup={demo ? undefined : 'dialog'} onClick={(event) => {
          if (!navigate || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
          event.preventDefault()
          navigate('/create')
        }}>{copy('Створити кімнату', 'Create a room')}</a>}
        <div className="entry-divider">{copy('або', 'or')}</div>
      </>}
      <form className="form-stack" onSubmit={submit}>
        <label className="field">
          {copy('Є код кімнати?', 'Have a room code?')}
          <input ref={input} name="code" placeholder={copy('Наприклад, K7M4-P9TX', 'For example, K7M4-P9TX')} maxLength={32}
            autoCapitalize="characters" autoComplete="off" spellCheck={false} readOnly={loading}
            aria-describedby={[error && 'room-code-error', demo && 'demo-room-code'].filter(Boolean).join(' ') || undefined}
            onChange={() => { if (!retryAt) setFailure(undefined) }} />
        </label>
        {error && <p id="room-code-error" className="field-error" role="alert">{error}</p>}
        <button className="button soft" type="submit" disabled={loading || Boolean(retryAt)}
          aria-busy={loading || undefined}>{copy('Приєднатися до кімнати', 'Join a room')}</button>
      </form>
      {demo && <small className="demo-caption" id="demo-room-code">{copy('Демо · код працює лише в цій вкладці.', 'Demo · the code works in this tab only.')}</small>}
    </section>
  </main>
}

export function RoomParticipantIcons({ count, names }: { count: number; names?: string[] }) {
  const language = useLanguage()
  const shown = names?.length ?? Math.min(count, 3)
  const total = participantCount(count, language)
  const label = names?.length ? `${total}: ${names.join(', ')}` : total
  return <span className="membership-people" role="img" aria-label={label}>
    {Array.from({ length: shown }, (_, index) =>
      <span key={index} title={names?.[index]} aria-hidden="true"><Icon name="person" size={14} /></span>)}
    {count > shown && <span aria-hidden="true">+{count - shown}</span>}
  </span>
}

export function InvitationContent({ code, href, guest, demo = false }: { code: string; href: string; guest?: string; demo?: boolean }) {
  const copy = useCopy()
  const language = useLanguage()
  const canonical = normalizeRoomCode(code)
  const formatted = canonical ? formatRoomCode(canonical) : code
  const url = demo ? new URL(href, window.location.href).href : localizedInvitationUrl(href, language)

  return <div className="form-stack">
    <ShareQr url={url} />
    <div className="invite-code"><span>{copy("Код кімнати", "Room code")}</span><code>{formatted}</code></div>
    <div className="invite-preview"><Icon name="link" /><code>{url}</code></div>
    <div className="invite-copy-actions">
      <CopyButton value={formatted} label={copy("Скопіювати код", "Copy code")} target="код" guest={guest} primary />
      <CopyButton value={url} label={copy("Скопіювати посилання", "Copy link")} target="посилання" guest={guest} />
    </div>
    {demo && <a className="button navigation-action" href={href}><Icon name="link" /> {copy("Відкрити демо-запрошення", "Open demo invitation")} <Icon name="chevron" size={16} /></a>}
    {demo && <p className="muted">{copy("Це демо працює лише в цій вкладці.", "This demo works in this tab only.")}</p>}
  </div>
}
