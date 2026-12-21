import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { AccessPurpose } from '../../domain/profile-access'
import { ApiError, invitationTokenPattern } from '../transport/api'
import { guestSession, queryClient } from '../identity/guest-session'
import { identityApi } from '../identity/identity-api'
import type { AccessPreview } from '../identity/identity-api'
import { useApiCopy, useCopy } from '../localization/language'
import { useNotificationDialog } from '../notifications/notification-dialog'
import { canRetryRead, rateLimitDeadline } from '../shared/feedback/route-failure'
import type { ReportFailure } from '../shared/feedback/route-failure'
import { Icon } from '../shared/ui/Icon'
import { useBackdropDismiss } from '../shared/hooks/use-backdrop-dismiss'
import { useLoadingPromptDelay } from '../shared/ui/LoadingPrompt'
import { useMounted } from '../shared/hooks/use-mounted'

function verifyReceivingSession() {
  return queryClient.fetchQuery(guestSession.options).then(() => true, () => false)
}

export function RecoveryPrompt({ fragment, path, onSuccess, onFailure }: {
  fragment: string; path: string; onSuccess: (purpose: AccessPurpose, guest: string) => void
  onFailure: ReportFailure
}) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  // The parent keys the prompt by path and fragment. Keep the preview's original route and language.
  const [initial] = useState(() => ({ copy, apiMessage, onFailure }))
  const token = fragment.slice(1)
  const [preview, setPreview] = useState<AccessPreview>()
  const [busy, setBusy] = useState(false)
  const redeeming = useRef(false)
  const dismissing = useRef(false)
  const mounted = useMounted()
  const valid = invitationTokenPattern.test(token)
  const showLoadingPrompt = useLoadingPromptDelay(valid && !preview)
  const showPrompt = Boolean(preview) || showLoadingPrompt
  const dialog = useRef<HTMLDialogElement>(null)
  const notificationSlot = useRef<HTMLDivElement>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const progress = useRef<HTMLParagraphElement>(null)
  const titleId = useId()

  useLayoutEffect(() => {
    if (!showPrompt || !dialog.current || dialog.current.open) return
    dialog.current.showModal()
    title.current?.focus()
  }, [showPrompt])
  useNotificationDialog(dialog, notificationSlot, showPrompt)

  useEffect(() => {
    const { copy, apiMessage, onFailure } = initial
    if (!valid) {
      onFailure({ reason: copy("Посилання неповне або має неправильний формат. Відкрий повне приватне посилання.", "This link is incomplete or invalid. Open the full private link.") })
      return
    }
    const controller = new AbortController()
    const startingGuest = queryClient.getQueryData<string | null>(guestSession.options.queryKey)
    const sameReceiver = guestSession.feedbackScope(startingGuest)
    void identityApi.accessPreview(token, controller.signal).then((result) => {
      if (!controller.signal.aborted) setPreview(result)
    }).catch(async (error) => {
      if (controller.signal.aborted) return
      const limited = error instanceof ApiError && error.status === 429
      if (!limited && !canRetryRead(error)) return onFailure({ reason: { error } })

      // Landing may retain the original link only after the receiving session is verified.
      // Capture the displayed countdown before waiting for verification.
      const reason = limited ? apiMessage(error) : { error }
      const verified = await verifyReceivingSession()
      if (controller.signal.aborted) return
      if (verified && (startingGuest === undefined || sameReceiver())) {
        onFailure({ reason, recovery: 'route', retryAt: rateLimitDeadline(error) })
      } else {
        onFailure({ reason, recovery: 'reopen-original-link' })
      }
    })
    return () => controller.abort()
  }, [token, valid, initial])

  useLayoutEffect(() => {
    if (busy) progress.current?.focus()
  }, [busy])

  function cancel() {
    if (redeeming.current) return
    // The focused confirmation stays interactive until the home document loads.
    dismissing.current = true
    location.replace('/')
  }
  const backdrop = useBackdropDismiss(cancel)

  function sessionNote(hasSession: boolean | undefined) {
    if (hasSession === undefined) return copy(' Перевірити чинну сесію не вдалося.', ' Could not verify the current session.')
    if (hasSession) return copy(' У браузері є чинна сесія.', ' This browser has an active session.')
    return copy(' У браузері зараз немає чинної сесії.', ' There is no active session in this browser.')
  }

  async function recover() {
    if (!preview || dismissing.current || redeeming.current) return
    redeeming.current = true
    setBusy(true)
    const isCurrentPrompt = () => mounted.current && location.pathname === path && location.hash === fragment
    try {
      const result = await guestSession.recover(token, preview)
      if (!isCurrentPrompt()) return
      if (result.kind === 'recovered') {
        onSuccess(result.purpose, result.guest)
        return
      }
      if (result.kind === 'rate-limited') {
        const reason = { error: result.error }
        if (result.canRetry) onFailure({ reason, recovery: 'route', retryAt: result.retryAt })
        else onFailure({ reason, recovery: 'reopen-original-link' })
        return
      }
      const reason = copy("Не вдалося підтвердити результат. Посилання вже могло бути використане.", "Could not confirm the result. The link may already have been used.") + sessionNote(result.hasSession) +
        copy(" Перевір кімнати на головній. Якщо доступу немає, використай нове посилання зі своєї чинної сесії, якщо вона ще є.", " Check your rooms on the homepage. If you still can’t access them, get a new link from an active session if you have one.")
      onFailure({ reason, recovery: 'check-rooms' })
    } catch (error) {
      if (!isCurrentPrompt()) return
      if (error instanceof ApiError && ['receiver_changed', 'active_session_limit'].includes(error.code)) {
        const message = error.code === 'receiver_changed' ? apiMessage(error) :
          copy("Немає вільної сесії. Спробуй ще раз, коли вона звільниться, або відкрий окреме посилання для перенесення доступу.", "No session slot is available. Try again when one frees up, or use an access transfer link.")
        // Bind a new preview to the verified receiving session after a rejected redemption.
        const verified = await verifyReceivingSession()
        if (isCurrentPrompt()) onFailure({ reason: message, recovery: verified ? 'route' : 'check-rooms' })
      } else {
        onFailure({ reason: { error } })
      }
    } finally {
      if (isCurrentPrompt()) setBusy(false)
      redeeming.current = false
    }
  }

  const connecting = preview?.purpose === 'connect'
  const alreadyConnected = connecting && preview?.receiver.kind === 'same-profile'
  if (!valid) return null
  const checkingLink = copy('Перевіряємо посилання…', 'Checking link…')
  if (!showPrompt) return <p className="sr-only" role="status">{checkingLink}</p>
  const actionTitle = connecting ? copy('Підключити пристрій', 'Connect a device') : copy('Відновити доступ', 'Recover access')
  return <dialog className="sheet recovery-prompt" ref={dialog} aria-labelledby={titleId}
    {...backdrop} closedby={busy ? 'none' : 'closerequest'} onKeyDown={(event) => {
      if (redeeming.current && event.key === 'Escape') event.preventDefault()
    }} onCancel={(event) => {
      event.preventDefault()
      cancel()
    }}>
    <span className="entry-emblem"><Icon name="devices" size={32} /></span>
    <h1 id={titleId} ref={title} tabIndex={-1}>{preview ? actionTitle : copy('Доступ до профілю', 'Profile access')}</h1>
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
    </> : <p className="route-loading-status" role="status"><span className="spinner" aria-hidden="true" />{checkingLink}</p>}
    {busy && <p role="status" className="sr-only" ref={progress} tabIndex={-1}>{connecting ? copy("Підключаємо пристрій…", "Connecting device…") : copy("Відновлюємо доступ…", "Recovering access…")}</p>}
    <button className="button quiet" type="button" disabled={busy} onClick={cancel}>
      {copy("Скасувати", "Cancel")}
    </button>
  </dialog>
}
