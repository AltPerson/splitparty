import { useCopy, useLanguage } from './language'
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode, RefObject } from 'react'
import { createPortal } from 'react-dom'
import { guestSession, queryClient } from './guest-session'
import { advance, duration, enqueue, notificationCopy, notificationMessage } from './notification-events'
import type { Notice, NotificationEvent } from './notification-events'
import { Icon } from './ui'

type DialogHost = { element: HTMLDialogElement; slot: HTMLElement }
type Scope = (guest?: string | null) => () => boolean
type Begin = (guest?: string | null, contextIsCurrent?: () => boolean) =>
  (event: NotificationEvent, details?: Notice['details']) => (() => void) | undefined
const notifications = createContext<{
  begin: Begin
  scope: Scope
  invalidate: () => void
  mount: (host: DialogHost) => () => void
} | null>(null)

export function useNotifications() {
  const context = useContext(notifications)
  if (!context) throw new Error('Missing notification provider')
  return context
}

export function useNotificationDialog(dialog: RefObject<HTMLDialogElement | null>, slot: RefObject<HTMLDivElement | null>, open = true) {
  const { mount } = useNotifications()
  useLayoutEffect(() => {
    const element = dialog.current
    if (!open || !element?.open || !slot.current) return
    const remove = mount({ element, slot: slot.current })
    element.addEventListener('close', remove, { once: true })
    return () => {
      element.removeEventListener('close', remove)
      remove()
    }
  }, [dialog, slot, mount, open])
}

export function NotificationProvider({ children }: { children: ReactNode }) {
  const routeEpoch = useRef(0)
  const [delivery, setDelivery] = useState<{ waiting: Notice[]; active?: Notice }>({ waiting: [] })
  const [dialogs, setDialogs] = useState<DialogHost[]>([])
  const reconcile = useCallback(() => {
    const now = Date.now()
    setDelivery(({ waiting, active }) => advance(waiting, active, now))
  }, [])
  const invalidate = useCallback(() => {
    routeEpoch.current++
    reconcile()
  }, [reconcile])

  useEffect(() => queryClient.getQueryCache().subscribe(({ query }) => {
    if (query.queryKey[0] === 'session') reconcile()
  }), [reconcile])

  const dismiss = useCallback((item: Notice) => {
    const now = Date.now()
    setDelivery(({ active, waiting }) => advance(waiting.filter((entry) => entry !== item), active === item ? undefined : active, now))
  }, [])
  const scope = useCallback<Scope>((guest) => {
    const epoch = routeEpoch.current
    const url = location.href
    const validGuest = guest === undefined ? undefined : guestSession.feedbackScope(guest)
    return () => epoch === routeEpoch.current && url === location.href && (validGuest?.() ?? true)
  }, [])
  const begin = useCallback<Begin>((guest, contextIsCurrent) => {
    const inScope = scope(guest)
    const valid = () => inScope() && (contextIsCurrent?.() ?? true)
    let terminal = false
    return (event, details) => {
      if (terminal) return
      terminal = true
      if (!valid()) return
      const queuedAt = Date.now()
      const item = { event, valid, queuedAt, details }
      setDelivery(({ active, waiting }) => {
        const current = advance(waiting, active, queuedAt)
        if (!current.active) return { active: item, waiting: current.waiting }
        return { active: current.active, waiting: enqueue(current.waiting, item) }
      })
      return () => dismiss(item)
    }
  }, [dismiss, scope])

  const mount = useCallback((host: DialogHost) => {
    setDialogs((stack) => [...stack, host])
    return () => setDialogs((stack) => stack.filter((entry) => entry !== host))
  }, [])
  const context = useMemo(() => ({ begin, scope, invalidate, mount }), [begin, scope, invalidate, mount])
  const { active } = delivery
  const host = dialogs.filter(({ element }) => element.open && element.isConnected).at(-1)
  return <notifications.Provider value={context}>
    <NotificationDelivery item={active?.valid() ? active : undefined} host={host} dismiss={dismiss} />
    {children}
  </notifications.Provider>
}

function NotificationDelivery({ item, host, dismiss }: {
  item: Notice | undefined; host: DialogHost | undefined; dismiss: (item: Notice) => void
}) {
  const copy = useCopy()
  const language = useLanguage()
  const polite = useRef<HTMLSpanElement>(null)
  const urgent = useRef<HTMLSpanElement>(null)
  const card = useRef<HTMLDivElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const announced = useRef<Notice>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const restoreOnDismiss = useRef<{ item: Notice; prior: HTMLElement | null; button: HTMLButtonElement | null }>(null)
  const timer = useRef<{ item: Notice; remaining: number }>(null)
  const [leaving, setLeaving] = useState<Notice>()
  const closeNotice = useCallback((notice: Notice) => {
    if (window.matchMedia('(width < 48rem) and (prefers-reduced-motion: no-preference)').matches &&
      card.current && !card.current.hasAttribute('data-constrained')) {
      setLeaving(notice)
    } else dismiss(notice)
  }, [dismiss])

  function dismissFromControl() {
    if (!item) return
    if (card.current?.contains(document.activeElement)) {
      restoreOnDismiss.current = { item, prior: returnFocus.current, button: closeButton.current }
    }
    closeNotice(item)
  }

  useLayoutEffect(() => {
    const restore = restoreOnDismiss.current
    if (!restore || restore.item === item) return
    restoreOnDismiss.current = null
    if (document.activeElement !== document.body && document.activeElement !== restore.button) return
    const prior = restore.prior
    const canRestore = prior?.isConnected && prior.getClientRects().length && !prior.matches(':disabled') &&
      !prior.closest('[inert]') && (!host || host.element.contains(prior))
    const fallback = host ? host.element.querySelector<HTMLElement>('.sheet-header button:enabled, [tabindex="-1"]') :
      document.querySelector<HTMLElement>('#main h1[tabindex], #main[tabindex]')
    const target = canRestore ? prior : fallback
    target?.focus({ preventScroll: true })
  }, [item, host])

  useEffect(() => {
    if (!leaving) return
    if (leaving !== item) { setLeaving(undefined); return }
    const animationSeconds = parseFloat(card.current ? getComputedStyle(card.current).animationDuration : '0')
    const timeout = window.setTimeout(() => { setLeaving(undefined); dismiss(leaving) }, animationSeconds * 1000)
    return () => window.clearTimeout(timeout)
  }, [leaving, item, dismiss])

  useEffect(() => {
    if (!item || announced.current === item) return
    // Let the new host and its initially empty live regions reach the accessibility tree.
    let announce = 0
    const frame = requestAnimationFrame(() => {
      announce = requestAnimationFrame(() => {
        if (!item.valid() || (host && !host.element.open)) return
        const region = notificationCopy[item.event][0] === 'error' ? urgent.current : polite.current
        if (region) {
          announced.current = item
          region.textContent = item.details?.message ?? notificationMessage(item.event, language, item.details?.person, item.details?.previousPerson)
        }
      })
    })
    return () => {
      cancelAnimationFrame(frame)
      cancelAnimationFrame(announce)
    }
  }, [item, host, language])
  useLayoutEffect(() => {
    if (!item) {
      announced.current = null
      timer.current = null
    }
    const politeRegion = polite.current
    const urgentRegion = urgent.current
    return () => {
      if (politeRegion) politeRegion.textContent = ''
      if (urgentRegion) urgentRegion.textContent = ''
    }
  }, [item, host])

  useLayoutEffect(() => {
    const element = card.current
    if (!item || !element) return
    if (timer.current?.item !== item) timer.current = { item, remaining: duration(item.event) }
    const clock = timer.current
    let disposed = false
    let started: number | undefined
    let timeout: number | undefined
    function pause() {
      window.clearTimeout(timeout)
      if (started !== undefined) clock.remaining = Math.max(0, clock.remaining - (performance.now() - started))
      started = undefined
    }
    function resume() {
      if (disposed || started !== undefined || document.hidden || element?.matches(':hover, :focus-within, [data-host-moving]')) return
      started = performance.now()
      timeout = window.setTimeout(() => { if (item) closeNotice(item) }, clock.remaining)
    }
    const visibility = () => { if (document.hidden || element.hasAttribute('data-host-moving')) pause(); else resume() }
    const hostVisibility = new MutationObserver(visibility)
    hostVisibility.observe(element, { attributes: true, attributeFilter: ['data-host-moving'] })
    const focusOut = () => queueMicrotask(() => { if (element.isConnected) resume() })
    element.addEventListener('pointerenter', pause)
    element.addEventListener('pointerleave', resume)
    element.addEventListener('focusin', pause)
    element.addEventListener('focusout', focusOut)
    document.addEventListener('visibilitychange', visibility)
    resume()
    return () => {
      disposed = true
      pause()
      element.removeEventListener('pointerenter', pause)
      element.removeEventListener('pointerleave', resume)
      element.removeEventListener('focusin', pause)
      element.removeEventListener('focusout', focusOut)
      document.removeEventListener('visibilitychange', visibility)
      hostVisibility.disconnect()
    }
  }, [item, host, closeNotice])

  useLayoutEffect(() => () => { returnFocus.current = null }, [item, host])

  useLayoutEffect(() => {
    const element = card.current
    if (!item || !element) return
    const viewport = window.visualViewport
    const dialog = host?.element
    const wide = window.matchMedia('(min-width: 48rem)')
    let frame = 0

    function coveredControl(target: EventTarget | null) {
      if (!element || dialog || wide.matches || !(target instanceof Element) || element.contains(target)) return
      const control = target.closest<HTMLElement>('button, a[href], input, select, textarea, summary, [contenteditable], [tabindex="0"]')
      if (!control || !control.getClientRects().length) return
      const box = control.getBoundingClientRect()
      const { left, right } = element.getBoundingClientRect()
      const top = Number.parseFloat(element.style.getPropertyValue('--notice-y'))
      if (box.left < right && box.right > left && box.top < top + element.offsetHeight && box.bottom > top) return control
    }

    const moveCoveredFocus = (target: EventTarget | null) => {
      const control = coveredControl(target)
      if (!control) return false
      returnFocus.current = control
      closeButton.current?.focus({ preventScroll: true })
      return true
    }
    const guardActivation = (event: KeyboardEvent | MouseEvent) => {
      if (event instanceof KeyboardEvent && event.key !== 'Enter' && event.key !== ' ') return
      if (event instanceof MouseEvent && event.detail !== 0) return
      if (!moveCoveredFocus(event.target)) return
      event.preventDefault()
      event.stopPropagation()
    }

    const place = () => {
      if (element.hasAttribute('data-leaving')) return
      const inset = parseFloat(getComputedStyle(document.documentElement).fontSize) * .75
      const viewLeft = viewport?.offsetLeft ?? 0
      const viewTop = viewport?.offsetTop ?? 0
      const viewWidth = !wide.matches && (viewport?.scale ?? 1) === 1 ? window.innerWidth :
        viewport?.width ?? document.documentElement.clientWidth
      const viewBottom = viewTop + (viewport?.height ?? document.documentElement.clientHeight)
      const edge = wide.matches ? inset : 0
      const top = viewTop + edge
      const bottom = viewBottom - inset
      element.style.setProperty('--notice-width', Math.max(0, viewWidth - edge * 2) + 'px')
      element.style.setProperty('--notice-max-height', Math.max(0, viewBottom - top) + 'px')
      const { offsetWidth: width, offsetHeight: height } = element
      const left = viewLeft + viewWidth - edge - width
      let y = top
      if (dialog) {
        const rect = dialog.getBoundingClientRect()
        if (left < rect.right + inset && left + width > rect.left - inset &&
          y < rect.bottom + inset && y + height > rect.top - inset) {
          const above = Math.min(bottom - height, rect.top - inset - height)
          const below = Math.max(top, rect.bottom + inset)
          y = above >= top ? above : below
        }
      } else if (wide.matches) {
        const gap = inset / 3
        const controls = [...document.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, summary')]
          .filter((node) => !element.contains(node) && !node.closest('[inert], dialog'))
          .map((node) => node.getBoundingClientRect())
          .filter((box) => box.width && box.height && box.top < bottom && box.bottom > top &&
            box.left < left + width && box.right > left)
        for (const control of controls.sort((first, second) => first.top - second.top)) {
          if (y < control.bottom + gap && y + height > control.top - gap) y = control.bottom + gap
        }
      }
      const constrained = Boolean(dialog || wide.matches) && (y < top || y + height > bottom)
      element.style.setProperty('--notice-right', Math.max(0, document.documentElement.clientWidth - viewLeft - viewWidth + edge) + 'px')
      // The root can reserve a scrollbar gutter on both sides of a room.
      const gutterLeft = document.body.getBoundingClientRect().left + window.scrollX
      element.style.setProperty('--notice-left', viewLeft - gutterLeft + 'px')
      element.style.setProperty('--notice-y', y + 'px')
      element.toggleAttribute('data-constrained', constrained)
      // During the sheet transition its transform temporarily changes the
      // containing block of fixed descendants. Reveal the edge card when it ends.
      element.toggleAttribute('data-host-moving', Boolean(dialog && !constrained && getComputedStyle(dialog).transform !== 'none'))
      moveCoveredFocus(document.activeElement)
    }
    const schedule = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(place)
    }
    const onFocus = (event: FocusEvent) => { moveCoveredFocus(event.target); schedule() }
    const resize = new ResizeObserver(schedule)
    resize.observe(element)
    if (dialog) resize.observe(dialog)
    const changes = new MutationObserver(schedule)
    const surface = dialog ?? document.querySelector('#main')
    // Observe new controls and text without observing our own positioning writes.
    if (surface) changes.observe(surface, { childList: true, subtree: true, characterData: true })
    window.addEventListener('resize', schedule)
    window.addEventListener('scroll', schedule, true)
    document.addEventListener('focusin', onFocus)
    document.addEventListener('keydown', guardActivation, true)
    document.addEventListener('click', guardActivation, true)
    viewport?.addEventListener('resize', schedule)
    viewport?.addEventListener('scroll', schedule)
    dialog?.addEventListener('animationstart', schedule)
    dialog?.addEventListener('animationend', schedule)
    place()
    return () => {
      cancelAnimationFrame(frame)
      resize.disconnect()
      changes.disconnect()
      window.removeEventListener('resize', schedule)
      window.removeEventListener('scroll', schedule, true)
      document.removeEventListener('focusin', onFocus)
      document.removeEventListener('keydown', guardActivation, true)
      document.removeEventListener('click', guardActivation, true)
      viewport?.removeEventListener('resize', schedule)
      viewport?.removeEventListener('scroll', schedule)
      dialog?.removeEventListener('animationstart', schedule)
      dialog?.removeEventListener('animationend', schedule)
    }
  }, [item, host])

  const tone = item && notificationCopy[item.event][0]
  const contents = <>
    <span role="status" ref={polite} className="sr-only" data-notification-polite />
    <span role="alert" ref={urgent} className="sr-only" data-notification-urgent />
    {item && <div ref={card} className="notification" data-tone={tone} data-leaving={leaving === item || undefined}
      role={host ? undefined : 'region'} aria-label={host ? undefined : copy("Сповіщення", "Notification")} onFocus={(event) => {
      if (event.relatedTarget instanceof HTMLElement && !event.currentTarget.contains(event.relatedTarget)) returnFocus.current = event.relatedTarget
    }} onKeyDown={(event) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      dismissFromControl()
    }}>
      <span className="notification-icon"><Icon name={tone === 'success' ? 'check' : tone === 'warning' ? 'warning' : tone === 'error' ? 'error' : 'info'} size={18} /></span>
      <div className="notification-content"><p>{item.details?.message ?? notificationMessage(item.event, language, item.details?.person, item.details?.previousPerson)}</p></div>
      <button ref={closeButton} className="icon-button" type="button" aria-label={copy("Закрити сповіщення", "Dismiss notification")}
        onClick={dismissFromControl}><Icon name="close" size={16} /></button>
    </div>}
  </>
  return host ? createPortal(contents, host.slot) : contents
}
