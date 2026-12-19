import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useApiCopy, useCopy } from './language'
import { ApiError, isAmbiguousWrite } from './api'
import { identityApi } from './identity-api'
import type { AccessCredential, AccessOptions } from './identity-api'
import type { AccessPurpose, AccessState } from '../domain/profile-access'
import { guestSession } from './guest-session'
import { Icon, Sheet } from './ui'
import { ShareQr } from './share-qr'
import { useRecoverySessionStatus } from './recovery-session-status'
import { useNotifications } from './notifications'
import { CopyButton } from './copy-button'

const terminalNotes = {
  expired: ['Термін дії посилання минув.', 'This link has expired.'],
  revoked: ['Посилання відкликано.', 'This link was revoked.'],
  replaced: ['Це посилання замінено новим.', 'This link has been replaced.'],
  unavailable: ['Не вдалося перевірити посилання.', 'Could not verify this link.'],
} as const
const modeTitle = {
  connect: ['Підключення пристрою', 'Connect a device'],
  transfer: ['Перенесення доступу', 'Transfer access'],
} as const

export function RecoveryDialog({ guest, onClose, onSessionLost, qrVisible, onQrVisible }: {
  guest: string; onClose: () => void; onSessionLost: () => void
  qrVisible: boolean; onQrVisible: (visible: boolean) => void
}) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const { begin } = useNotifications()
  const [mode, setMode] = useState<AccessPurpose>()
  const [credentials, setCredentials] = useState<Partial<Record<AccessPurpose, AccessCredential>>>({})
  const [options, setOptions] = useState<AccessOptions>()
  const [optionsError, setOptionsError] = useState(false)
  const [retryingOptions, setRetryingOptions] = useState(false)
  const [nextIssue, setNextIssue] = useState<Record<AccessPurpose, number>>({ connect: 0, transfer: 0 })
  const [now, setNow] = useState(Date.now)
  const [feedback, setFeedback] = useState<{ error: boolean; message: string }>()
  const [busy, setBusy] = useState(false)
  const writing = useRef(false)
  const generation = useRef(0)
  const optionsRead = useRef<AbortController | undefined>(undefined)
  const optionsRetryAt = useRef(0)
  const linkView = useRef<HTMLDivElement>(null)
  const modesView = useRef<HTMLDivElement>(null)
  const openedMode = useRef(false)
  const regenerate = useRef<HTMLButtonElement>(null)
  const qrRef = useCallback((node: SVGSVGElement | null) => { onQrVisible(node !== null) }, [onQrVisible])
  const credential = mode ? credentials[mode] : undefined

  useLayoutEffect(() => {
    if (mode) {
      openedMode.current = true
      linkView.current?.focus()
    } else if (openedMode.current) {
      modesView.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    }
  }, [mode])

  const cancelOptionsRead = useCallback(() => {
    optionsRead.current?.abort()
    optionsRead.current = undefined
    setRetryingOptions(false)
  }, [])

  const refreshOptions = useCallback(async (retry = false) => {
    if (optionsRead.current || (optionsRetryAt.current > 0 && (!retry || Date.now() < optionsRetryAt.current)) ||
      document.visibilityState !== 'visible' || !navigator.onLine) return
    const request = new AbortController()
    optionsRead.current = request
    optionsRetryAt.current = 0
    setRetryingOptions(retry)
    setOptions(undefined)
    setOptionsError(false)
    try {
      const next = await guestSession.scoped(guest, (actor) => identityApi.accessOptions(actor, request.signal), request.signal)
      if (!request.signal.aborted) {
        const time = Date.now()
        setNow(time)
        setOptions(next)
        // Keep a countdown already in progress when revisiting the chooser.
        setNextIssue((current) => ({
          connect: current.connect > time ? current.connect : time + next.retryAfter.connect * 1000,
          transfer: current.transfer > time ? current.transfer : time + next.retryAfter.transfer * 1000,
        }))
      }
    } catch (error) {
      if (!request.signal.aborted) {
        if (error instanceof ApiError && error.status === 429) {
          setNow(Date.now())
          optionsRetryAt.current = error.retryAt ?? Date.now() + 60_000
        }
        setOptionsError(true)
      }
    } finally {
      if (optionsRead.current === request) {
        optionsRead.current = undefined
        setRetryingOptions(false)
      }
    }
  }, [guest])

  function clearCredential(state: Exclude<AccessState, 'pending'> | 'unavailable') {
    if (!mode) return
    if (linkView.current?.contains(document.activeElement) && document.activeElement !== regenerate.current) {
      linkView.current.focus()
    }
    generation.current++
    setCredentials((current) => ({ ...current, [mode]: undefined }))
    if (state === 'consumed') {
      setFeedback(undefined)
      begin(guest)('sourceConnected')
      void refreshOptions()
    } else setFeedback({ error: state === 'unavailable', message: copy(terminalNotes[state][0], terminalNotes[state][1]) })
  }

  const status = useRecoverySessionStatus(guest, qrVisible ? credential : undefined,
    onSessionLost, clearCredential)
  useEffect(() => {
    const update = () => setNow(Date.now())
    const timer = window.setInterval(update, 1_000)
    window.addEventListener('focus', update)
    document.addEventListener('visibilitychange', update)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', update)
      document.removeEventListener('visibilitychange', update)
    }
  }, [])
  useEffect(() => {
    const timers = Object.values(credentials).filter((item) => item !== undefined).map((item) => window.setTimeout(() => {
      setCredentials((current) => current[item.purpose] === item ? { ...current, [item.purpose]: undefined } : current)
      if (mode === item.purpose && !writing.current) {
        generation.current++
        if (linkView.current?.contains(document.activeElement) && document.activeElement !== regenerate.current) {
          linkView.current.focus()
        }
        setFeedback({ error: false, message: copy(...terminalNotes.expired) })
      }
    }, Math.max(0, item.expiresAt * 1000 - Date.now())))
    return () => timers.forEach((timer) => window.clearTimeout(timer))
  // eslint-disable-next-line react-hooks/exhaustive-deps -- Keep expiry tied to credentials and mode. The countdown recreates copy every second.
  }, [credentials, mode])
  useLayoutEffect(() => {
    if (mode) return
    const refreshVisible = () => {
      if (document.visibilityState === 'visible' && navigator.onLine) {
        void refreshOptions()
      } else {
        cancelOptionsRead()
        setOptions(undefined)
        setOptionsError(optionsRetryAt.current > 0 || !navigator.onLine)
      }
    }
    refreshVisible()
    window.addEventListener('focus', refreshVisible)
    window.addEventListener('online', refreshVisible)
    window.addEventListener('offline', refreshVisible)
    document.addEventListener('visibilitychange', refreshVisible)
    return () => {
      cancelOptionsRead()
      window.removeEventListener('focus', refreshVisible)
      window.removeEventListener('online', refreshVisible)
      window.removeEventListener('offline', refreshVisible)
      document.removeEventListener('visibilitychange', refreshVisible)
    }
  }, [cancelOptionsRead, mode, refreshOptions])
  useEffect(() => {
    return () => {
      // eslint-disable-next-line react-hooks/exhaustive-deps -- Invalidate the latest generation, including writes started after this effect ran.
      generation.current++
      cancelOptionsRead()
    }
  }, [cancelOptionsRead, guest])

  async function issue(purpose: AccessPurpose) {
    if (writing.current || Date.now() < nextIssue[purpose]) return
    status.stop()
    cancelOptionsRead()
    const operation = ++generation.current
    writing.current = true
    setMode(purpose)
    setBusy(true)
    setCredentials((current) => ({ ...current, [purpose]: undefined }))
    setFeedback(undefined)
    try {
      const issued = await guestSession.scoped(guest, (actor) => identityApi.issueAccess(actor, purpose))
      if (generation.current !== operation) return
      const time = Date.now()
      setNow(time)
      setNextIssue((current) => ({ ...current, [purpose]: issued.expiresAt * 1000 }))
      if (issued.expiresAt * 1000 > time) setCredentials((current) => ({ ...current, [purpose]: issued }))
      else setFeedback({ error: false, message: copy(...terminalNotes.expired) })
    } catch (error) {
      if (generation.current !== operation) return
      if (error instanceof ApiError && error.status === 429) {
        setNow(Date.now())
        const retryAt = error.retryAt ?? Date.now() + 60_000
        setNextIssue((current) => ({ ...current, [purpose]: retryAt }))
        if (error.code !== 'profile_access_cooldown') setFeedback({ error: true, message: apiMessage(error) })
        return
      }
      const ambiguous = isAmbiguousWrite(error)
      setFeedback({ error: true, message: ambiguous ? copy("Не вдалося підтвердити створення посилання. Якщо його створено, воно діє до хвилини.", "Could not confirm link creation. If it was created, it expires within a minute.") :
        error instanceof ApiError && error.code === 'active_session_limit'
          ? copy("Досягнуто ліміту сесій. Вибери перенесення доступу.", "The session limit has been reached. Choose to transfer access.") : apiMessage(error) })
      void refreshOptions()
    } finally {
      writing.current = false
      if (generation.current === operation) setBusy(false)
    }
  }

  function openMode(purpose: AccessPurpose) {
    if (writing.current || (purpose === 'connect' && (optionsRead.current || !options || atLimit))) return
    const time = Date.now()
    setNow(time)
    setMode(purpose)
    setFeedback(undefined)
    const existing = credentials[purpose]
    if (existing && existing.expiresAt * 1000 > time) return
    if (time >= nextIssue[purpose]) void issue(purpose)
  }

  const remaining = mode ? Math.max(0, Math.ceil((nextIssue[mode] - now) / 1000)) : 0
  const countdown = String(Math.floor(remaining / 60)) + ':' + String(remaining % 60).padStart(2, '0')
  const showLink = credential && credential.expiresAt * 1000 > now
  const atLimit = options && options.activeSessions >= options.maxActiveSessions
  const title = mode ? copy(modeTitle[mode][0], modeTitle[mode][1]) : copy('Доступ до профілю', 'Profile access')
  const content = mode ? <div className="form-stack profile-access-link" role="region" aria-label={title}
    tabIndex={-1} ref={linkView}>
    {showLink && <>
      <ShareQr url={credential.url} recovery connect={credential.purpose === 'connect'} symbolRef={qrRef} />
      <div className="invite-preview"><code>{credential.url}</code></div>
    </>}
    <div className="profile-access-buttons">
      <CopyButton key={credential?.credentialId} value={!busy && showLink ? credential?.url : undefined}
        expiresAt={credential && credential.expiresAt * 1000} label={copy("Скопіювати посилання", "Copy link")}
        target="посилання" guest={guest} icon="link" />
      <button ref={regenerate} type="button" className="button quiet"
        disabled={busy || remaining > 0 || Boolean(mode === 'connect' && atLimit)} aria-busy={busy || undefined} onClick={() => void issue(mode)}>
        <Icon name="refresh" size={16} />
        <span>{copy("Оновити посилання", "Refresh link")} {remaining > 0 && <span aria-hidden="true">· {countdown}</span>}</span>
      </button>
    </div>
    {showLink && <p className="muted">{copy("Посилання дійсне 1 хвилину.", "The link is valid for 1 minute.")}</p>}
    {showLink && status.uncertain && <p role="status">{copy("Не вдалося перевірити посилання. Спробуємо ще раз.", "Could not verify the link. We’ll try again.")}</p>}
    <button type="button" className="button quiet profile-access-back" disabled={busy}
      onClick={() => {
        status.stop()
        cancelOptionsRead()
        generation.current++
        setOptions(undefined)
        setMode(undefined)
        setFeedback(undefined)
      }}>
      <Icon name="back" size={16} /> {copy("До способів доступу", "Back to access options")}
    </button>
  </div> : <div className="form-stack profile-access-options" ref={modesView}>
    {atLimit && <p role="status" className="muted profile-access-count">
      {options.activeSessions}/{options.maxActiveSessions} {copy("сесії", "sessions")}
    </p>}
    {optionsError && <p role="alert">{copy("Не вдалося перевірити активні сесії.", "Could not check active sessions.")}</p>}
    {!options && !optionsError && !retryingOptions && <p role="status" className="muted">{copy("Перевіряємо активні сесії…", "Checking active sessions…")}</p>}
    <button type="button" className="profile-access-option" disabled={!options || Boolean(atLimit)}
      onClick={() => openMode('connect')}>
      <span className="profile-access-icon"><Icon name="devices" /></span>
      <span><strong>{copy("Підключити пристрій", "Connect a device")}</strong>
        <span>{atLimit ? copy("Досягнуто ліміту сесій. Скористайся перенесенням доступу.", "The session limit has been reached. Use access transfer.") :
          copy("Користуйся профілем на кількох пристроях одночасно.", "Use your profile on more than one device.")}</span>
      </span>
      <Icon name={atLimit ? 'lock' : 'chevron'} size={17} />
    </button>
    <button type="button" className="profile-access-option" onClick={() => openMode('transfer')}>
      <span className="profile-access-icon"><Icon name="transfer" /></span>
      <span><strong>{copy("Перенести доступ", "Transfer access")}</strong>
        <span>{copy("Увійди на іншому пристрої та заверши попередні сеанси.", "Sign in on another device and end previous sessions.")}</span>
      </span>
      <Icon name="chevron" size={17} />
    </button>
    {(optionsError || retryingOptions) && <button type="button" className="button quiet" disabled={retryingOptions || now < optionsRetryAt.current}
      aria-busy={retryingOptions || undefined} onClick={() => void refreshOptions(true)}>{copy("Оновити стан сесій", "Refresh session status")}</button>}
  </div>
  return <Sheet key={mode ?? 'options'} title={title}
    onClose={onClose} onDismiss={status.stop} closingDisabled={busy}>
    {() => <div className="form-stack">
      {content}
      {feedback && <p role={feedback.error ? 'alert' : 'status'}>{feedback.message}</p>}
    </div>}
  </Sheet>
}
