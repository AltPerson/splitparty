import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useApiCopy, useCopy } from './language'
import { ApiError, invitationTokenPattern, isAmbiguousWrite } from './api'
import { identityApi } from './identity-api'
import type { AccessCredential, AccessOptions, AccessPreview } from './identity-api'
import type { AccessPurpose, AccessState } from '../domain/profile-access'
import { guestSession, queryClient } from './guest-session'
import { Icon, Sheet, useBackdropDismiss, useLoadingPromptDelay } from './ui'
import { ShareQr } from './share-qr'
import { useRecoverySessionStatus } from './recovery-session-status'
import { useNotificationDialog, useNotifications } from './notifications'
import { CopyButton } from './copy-button'
import { canRetryRead } from './route-failure'
import type { ReportFailure } from './route-failure'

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

export function RecoveryPrompt({ fragment, path, onSuccess, onFailure }: {
  fragment: string; path: string; onSuccess: (purpose: AccessPurpose, guest: string) => void
  onFailure: ReportFailure
}) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const token = fragment.slice(1)
  const [preview, setPreview] = useState<AccessPreview>()
  const [busy, setBusy] = useState(false)
  const active = useRef(false)
  const dismissing = useRef(false)
  const mounted = useRef(false)
  const valid = invitationTokenPattern.test(token)
  const showLoadingPrompt = useLoadingPromptDelay(valid && !preview)
  const showPrompt = Boolean(preview) || showLoadingPrompt
  const dialog = useRef<HTMLDialogElement>(null)
  const notificationSlot = useRef<HTMLDivElement>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const progress = useRef<HTMLParagraphElement>(null)
  const titleId = useId()

  useLayoutEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useLayoutEffect(() => {
    if (!showPrompt || !dialog.current || dialog.current.open) return
    dialog.current.showModal()
    title.current?.focus()
  }, [showPrompt])
  useNotificationDialog(dialog, notificationSlot, showPrompt)

  useEffect(() => {
    if (!valid) {
      onFailure(copy("Посилання неповне або має неправильний формат. Відкрий повне приватне посилання.", "This link is incomplete or invalid. Open the full private link."))
      return
    }
    const controller = new AbortController()
    const startingGuest = queryClient.getQueryData<string | null>(guestSession.options.queryKey)
    const sameReceiver = guestSession.feedbackScope(startingGuest)
    void identityApi.accessPreview(token, controller.signal).then((result) => {
      if (!controller.signal.aborted) setPreview(result)
    }).catch(async (error) => {
      if (controller.signal.aborted) return
      const message = apiMessage(error)
      const limited = error instanceof ApiError && error.status === 429
      if (!limited && !canRetryRead(error)) { onFailure(message); return }

      // Landing may retain the original link only after the receiving session is verified.
      const verified = await queryClient.fetchQuery(guestSession.options).then(() => true, () => false)
      if (controller.signal.aborted) return
      if (verified && (startingGuest === undefined || sameReceiver())) onFailure(message, true, undefined, limited ? error.retryAt ?? Date.now() + 60_000 : undefined)
      else onFailure(message.replace(/ (?:Спробуй ще раз|Try again)\.$/, '') + copy(" Відкрий початкове приватне посилання ще раз.", " Open the original private link again."))
    })
    return () => controller.abort()
  // eslint-disable-next-line react-hooks/exhaustive-deps -- Keep the original request's language. Rendering feedback must not repeat accessPreview.
  }, [token, valid, onFailure])

  useLayoutEffect(() => {
    if (busy) progress.current?.focus()
  }, [busy])

  function cancel() {
    if (active.current) return
    // The focused confirmation stays interactive until the home document loads.
    dismissing.current = true
    location.replace('/')
  }
  const backdrop = useBackdropDismiss(cancel)

  async function recover() {
    if (!preview || dismissing.current || active.current) return
    active.current = true
    setBusy(true)
    const current = () => mounted.current && location.pathname === path && location.hash === fragment
    try {
      const result = await guestSession.recover(token, preview)
      if (!current()) return
      if (result.kind === 'recovered') {
        onSuccess(result.purpose, result.guest)
        return
      }
      if (result.kind === 'rate-limited') {
        const message = apiMessage(result.error)
        if (result.canRetry) onFailure(message, true, undefined, result.retryAt)
        else onFailure(message + copy(" Відкрий початкове приватне посилання ще раз.", " Open the original private link again."))
        return
      }
      const sessionNote = result.hasSession === true ? copy(" У браузері є чинна сесія.", " This browser has an active session.") :
        result.hasSession === false ? copy(" У браузері зараз немає чинної сесії.", " There is no active session in this browser.") : copy(" Перевірити чинну сесію не вдалося.", " Could not verify the current session.")
      onFailure(copy("Не вдалося підтвердити результат. Посилання вже могло бути використане.", "Could not confirm the result. The link may already have been used.") + sessionNote +
        copy(" Перевір кімнати на головній. Якщо доступу немає, використай нове посилання зі своєї чинної сесії, якщо вона ще є.", " Check your rooms on the homepage. If you still can’t access them, get a new link from an active session if you have one."), 'check-rooms')
    } catch (error) {
      if (!current()) return
      if (error instanceof ApiError && ['receiver_changed', 'active_session_limit'].includes(error.code)) {
        const message = error.code === 'receiver_changed' ? apiMessage(error) :
          copy("Немає вільної сесії. Спробуй ще раз, коли вона звільниться, або відкрий окреме посилання для перенесення доступу.", "No session slot is available. Try again when one frees up, or use an access transfer link.")
        // Bind a new preview to the verified receiving session after a rejected redemption.
        const retry = await queryClient.fetchQuery(guestSession.options).then(() => true as const, () => 'check-rooms' as const)
        if (current()) onFailure(message, retry)
      } else {
        onFailure(apiMessage(error))
      }
    } finally {
      if (current()) setBusy(false)
      active.current = false
    }
  }

  const connecting = preview?.purpose === 'connect'
  const alreadyConnected = connecting && preview?.receiver.kind === 'same-profile'
  if (!valid) return null
  if (!showPrompt) return <p className="sr-only" role="status">{copy("Перевіряємо посилання…", "Checking link…")}</p>
  return <dialog className="sheet recovery-prompt" ref={dialog} aria-labelledby={titleId}
    {...backdrop} closedby={busy ? 'none' : 'closerequest'} onKeyDown={(event) => {
      if (active.current && event.key === 'Escape') event.preventDefault()
    }} onCancel={(event) => {
    event.preventDefault()
    cancel()
  }}>
    <span className="entry-emblem"><Icon name="devices" size={32} /></span>
    <h1 id={titleId} ref={title} tabIndex={-1}>{preview ? connecting ? copy("Підключити пристрій", "Connect a device") : copy("Відновити доступ", "Recover access") : copy("Доступ до профілю", "Profile access")}</h1>
    <div className="notification-slot" ref={notificationSlot} />
    {preview ? <>
      <p className="recovery-intro">{copy("Твій профіль і всі його кімнати стануть доступні в цьому браузері.", "Your profile and all its rooms will become available in this browser.")}</p>
      <div className="recovery-notice">
        <Icon name="info" size={19} />
        <strong>{copy("Що зміниться", "What will change")}</strong>
        <ul>
          {preview.receiver.kind === 'other-profile' && <li>{copy("Цей браузер перемкнеться з поточного профілю на профіль за посиланням.", "This browser will switch from your current profile to the profile in the link.")}</li>}
          <li>{connecting ? copy("Поточні сесії профілю залишаться активними.", "The profile’s current sessions will stay active.") : copy("Попередні сесії цього профілю завершаться.", "Previous sessions for this profile will end.")}</li>
          <li>{copy("Посилання одноразове.", "This link can only be used once.")}</li>
        </ul>
      </div>
      {alreadyConnected && <p role="status">{copy("Цей браузер уже має доступ до цього профілю. Відкрий посилання на іншому пристрої.", "This browser already has access to the profile. Open the link on another device.")}</p>}
      {!alreadyConnected && <button className="button primary" type="button" disabled={busy}
        aria-busy={busy || undefined} onClick={() => void recover()}>
        {connecting ? copy("Підтвердити підключення", "Confirm connection") : copy("Підтвердити перенесення", "Confirm transfer")}
      </button>}
    </> : <p className="route-loading-status" role="status"><span className="spinner" aria-hidden="true" />{copy("Перевіряємо посилання…", "Checking link…")}</p>}
    {busy && <p role="status" className="sr-only" ref={progress} tabIndex={-1}>{connecting ? copy("Підключаємо пристрій…", "Connecting device…") : copy("Відновлюємо доступ…", "Recovering access…")}</p>}
    <button className="button quiet" type="button" disabled={busy} onClick={cancel}>
      {copy("Скасувати", "Cancel")}
    </button>
  </dialog>
}
