import { Link, useNavigate } from 'react-router'
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { FormEvent, ReactNode } from 'react'
import { normalizeRoomCode } from '../../domain/room-codes'
import welcome from '../assets/art/room-welcome.webp'
import { Icon } from '../shared/ui/Icon'
import { useApiCopy, useCopy } from '../localization/language'

type EntryFailure = { apiError: unknown; retryAt?: number }
type EntryAttempt = { href: string } | EntryFailure

export function Landing({ currentGuest, home, inert, findRoom, memberships, creationUnavailable, creationLimits, canCreate }: {
  currentGuest: string | null | undefined
  home: boolean
  inert: boolean
  findRoom: (code: string, signal: AbortSignal) => Promise<EntryAttempt>
  memberships: ReactNode
  creationUnavailable?: { label: string; description: string }
  creationLimits: ReactNode
  canCreate: boolean
}) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const [loading, setLoading] = useState(false)
  const [failure, setFailure] = useState<EntryFailure | 'invalid-code'>()
  const error = failure === 'invalid-code'
    ? copy('Введи код із 8 символів, як у прикладі.', 'Enter an 8-character code, as shown in the example.')
    : failure && apiMessage(failure.apiError)
  const input = useRef<HTMLInputElement>(null)
  const pending = useRef<AbortController | null>(null)
  const [retryAt, setRetryAt] = useState(0)
  const creationReasonId = useId()
  const navigate = useNavigate()

  function cancelPreview() {
    pending.current?.abort()
    pending.current = null
    setLoading(false)
  }

  // Home stays mounted under route and hash overlays. Only the same guest may keep the typed code.
  const previousGuest = useRef(currentGuest)
  useLayoutEffect(() => {
    const replaced = previousGuest.current && previousGuest.current !== currentGuest
    previousGuest.current = currentGuest
    if (replaced) {
      if (input.current) input.current.value = ''
      setFailure(undefined)
      setRetryAt(0)
    }
    if (!home || replaced) cancelPreview()
  }, [currentGuest, home])
  useLayoutEffect(() => () => pending.current?.abort(), [])
  useEffect(() => {
    if (!retryAt) return
    const timer = window.setTimeout(() => { setRetryAt(0); setFailure(undefined) }, Math.max(0, retryAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [retryAt])

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!home || pending.current || Date.now() < retryAt) return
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
    // A local sheet can take over Home without changing the URL.
    const onFocus = (event: FocusEvent) => {
      if (event.target instanceof Element && event.target.closest('dialog[open]')) cancelPreview()
    }
    document.addEventListener('focusin', onFocus, { capture: true, signal: request.signal })
    try {
      const result = await findRoom(code, request.signal)
      if (request.signal.aborted) return
      if ('href' in result) {
        void navigate(result.href)
      } else {
        setFailure(result)
        setRetryAt(result.retryAt ?? 0)
      }
    } finally {
      document.removeEventListener('focusin', onFocus, true)
      if (pending.current === request) {
        pending.current = null
        setLoading(false)
      }
    }
  }

  return <main inert={inert} className="workspace entry room-landing" id="main" tabIndex={-1}>
    <img src={welcome} width="1152" height="648" alt="" />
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
        </> : <Link className="button primary" to="/create"
          aria-haspopup="dialog">{copy('Створити кімнату', 'Create a room')}</Link>}
        <div className="entry-divider">{copy('або', 'or')}</div>
      </>}
      <form className="form-stack" onSubmit={submit}>
        <label className="field">
          {copy('Є код кімнати?', 'Have a room code?')}
          <input ref={input} name="code" placeholder={copy('Наприклад, K7M4-P9TX', 'For example, K7M4-P9TX')} maxLength={32}
            autoCapitalize="characters" autoComplete="off" spellCheck={false} readOnly={loading}
            aria-describedby={error ? 'room-code-error' : undefined}
            onChange={() => { if (!retryAt) setFailure(undefined) }} />
        </label>
        {error && <p id="room-code-error" className="field-error" role="alert">{error}</p>}
        <button className="button soft" type="submit" disabled={loading || Boolean(retryAt)}
          aria-busy={loading || undefined}>{copy('Приєднатися до кімнати', 'Join a room')}</button>
      </form>
    </section>
  </main>
}
