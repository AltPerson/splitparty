import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { useCopy, useLanguage } from './language'
import type { MouseEvent, PointerEvent, ReactNode, SyntheticEvent } from 'react'
import { participantLabel, person, self } from './demo'
import type { DemoPerson } from './demo'
import { useNotificationDialog } from './notifications'

export function PayerLabel({ id, viewer, profile }: { id: string; viewer: string; profile?: DemoPerson }) {
  const language = useLanguage()
  const name = <bdi>{participantLabel(id, viewer, profile, language)}</bdi>
  if (language === 'en') return <>Paid by {id === viewer ? 'me' : name}</>
  if (id === viewer && profile?.paidVerb) return <>{name} {profile.paidVerb.toLocaleLowerCase('uk')}</>
  return <>{profile?.paidVerb ?? 'Хто оплатив:'} {name}</>
}

const paths = {
  trash: 'M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7m4-7v7',
  leave: 'M9 4H5a1 1 0 0 0-1 1v14a1 1 0 0 0 1 1h4 M9 12h12m-4-4 4 4-4 4',
  receipt: 'M5 3h14v18l-3-2-4 2-4-2-3 2z M8 8h8 M8 12h8 M8 16h4',
  calculator: 'M6 3h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z M8 7h8 M8 12h1 M15 12h1 M8 16h1 M15 16h1',
  edit: 'M4 16.5 15.5 5a2.1 2.1 0 0 1 3 3L7 19.5 4 20z M14 6.5l3 3',
  people: 'M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M22 21v-2a4 4 0 0 0-3-4 M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M16 3a4 4 0 0 1 0 8',
  person: 'M5 21v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2 M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
  devices: 'M2 4h13v10H2z M5 17h6 M8 14v3 M15 9h6v12h-6z M17 18h2',
  transfer: 'M3 8h14m-4-4 4 4-4 4 M21 16H7m4-4-4 4 4 4',
  refresh: 'M20 11a8 8 0 0 0-14-5L3 9m0-5v5h5m-4 4a8 8 0 0 0 14 5l3-3m0 5v-5h-5',
  back: 'm9 10-4 4 4 4 M5 14h10a4 4 0 0 0 4-4V6',
  enter: 'M13 4h6a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-6 M3 12h12 m-4-4 4 4-4 4',
  plus: 'M12 5v14 M5 12h14',
  close: 'm6 6 12 12 M18 6 6 18',
  chevron: 'm9 18 6-6-6-6',
  down: 'm6 9 6 6 6-6',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M12 6v6l4 2',
  check: 'm5 12 4 4L19 6',
  link: 'M10 13a4 4 0 0 0 6 1l4-4a4 4 0 0 0-6-6l-2 2 M14 11a4 4 0 0 0-6-1l-4 4a4 4 0 0 0 6 6l2-2',
  arrow: 'M4 12h15 m-6-6 6 6-6 6',
  outgoing: 'M5 19 19 5 M10 5h9v9',
  incoming: 'M19 5 5 19 M14 19H5v-9',
  wallet: 'M20 7H5a2 2 0 0 1 0-4h13 M3 5v14a2 2 0 0 0 2 2h15V7 M20 11h-6a3 3 0 0 0 0 6h6 M15 14h1',
  basket: 'M3 10h18l-2 10H5z M7 10l4-7 M17 10l-4-7 M9 14v3 M15 14v3',
  calendar: 'M4 6h16v15H4z M4 10h16 M8 3v5 M16 3v5',
  lock: 'M5 10h14v11H5z M8 10V7a4 4 0 0 1 8 0v3',
  shield: 'M12 22s7-3.4 7-10V5l-7-3-7 3v7c0 6.6 7 10 7 10Z M9 12l2 2 4-4',
  document: 'M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8z M14 3v5h5 M8 12h8 M8 16h8',
  more: 'M5 12h.01 M12 12h.01 M19 12h.01',
  coins: 'M16 6a6 3 0 1 1-12 0 6 3 0 0 1 12 0 M4 6v4a6 3 0 0 0 12 0V6 M4 10v4a6 3 0 0 0 12 0v-4 M4 14v4a6 3 0 0 0 12 0v-4 M19 9c1.3.5 2 1.2 2 2v7c0 1.2-.9 2-2 2.5',
  addPerson: 'M16 20v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0 M19 8v6 M16 11h6',
  info: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M12 11v6 M12 7h.01',
  help: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M9.5 8.5a2.5 2.5 0 1 1 4.7 1.2c-.8 1.1-2.2 1.5-2.2 3.3 M12 17h.01',
  globe: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M2 12h20 M12 2a15 15 0 0 1 0 20 15 15 0 0 1 0-20z',
  warning: 'M12 3 2 20h20z M12 9v4 M12 16h.01',
  error: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M9 9l6 6 M15 9l-6 6',
} as const

export type IconName = keyof typeof paths
export function Icon({ name, size = 20 }: { name: IconName; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round"><path d={paths[name]} /></svg>
}

export function PurchaseIcon() {
  return <span className="item-icon tone-sage"><Icon name="basket" /></span>
}

export function Person({ id, viewer = self, participant }: { id: string; viewer?: string; participant?: DemoPerson }) {
  const language = useLanguage()
  return <span className="person" dir="auto">{participantLabel(id, viewer, participant ?? person(id), language)}</span>
}

export function Empty({ image, title, children }: { image: string; title: string; children?: ReactNode }) {
  return <div className="surface empty"><img src={image} alt="" width="360" height="220" /><h2>{title}</h2>{children}</div>
}

function hitsBackdrop(event: MouseEvent<HTMLDialogElement>) {
  const dialog = event.currentTarget
  if (event.target !== dialog) return false
  const { left, right, top, bottom } = dialog.getBoundingClientRect()
  return event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom
}

export function useBackdropDismiss(dismiss: () => void) {
  const startedOnBackdrop = useRef(false)
  return {
    onPointerDown(event: PointerEvent<HTMLDialogElement>) {
      startedOnBackdrop.current = event.isPrimary && event.button === 0 && hitsBackdrop(event)
    },
    onPointerCancel() { startedOnBackdrop.current = false },
    onClick(event: MouseEvent<HTMLDialogElement>) {
      const canDismiss = startedOnBackdrop.current && event.detail > 0 && hitsBackdrop(event)
      startedOnBackdrop.current = false
      if (canDismiss) dismiss()
    },
  }
}

function preventNativeSwipe(event: TouchEvent) {
  if (event.cancelable) event.preventDefault()
}

export function Sheet({ title, children, onClose, onDismiss, variant, context, scrollLabel, closingDisabled = false, emblem, blurBackdrop, footer }: {
  title: string; children: (close: () => void, closeAfter: (notify: () => void) => void) => ReactNode; onClose: () => void
  onDismiss?: () => void
  variant?: 'expense' | 'compact' | 'room-menu' | 'picker' | 'room-detail' | 'route-loading'; context?: ReactNode; closingDisabled?: boolean
  emblem?: IconName
  blurBackdrop?: boolean
  scrollLabel?: string
  footer?: (close: () => void) => ReactNode
}) {
  const ref = useRef<HTMLDialogElement>(null)
  const notificationSlot = useRef<HTMLDivElement>(null)
  const afterClose = useRef<(() => void) | undefined>(undefined)
  const closing = useRef(false)
  const closeHandled = useRef(false)
  const swipe = useRef<{ id: number; startY: number; y: number; time: number; velocity: number } | undefined>(undefined)
  const titleId = useId()
  const finishClose = () => {
    if (closeHandled.current) return
    closeHandled.current = true
    const notify = afterClose.current
    afterClose.current = undefined
    onClose()
    notify?.()
  }
  const closeDialog = (dialog: HTMLDialogElement) => {
    dialog.close()
    finishClose()
  }
  const closeAfter = (notify?: () => void, swipeDuration?: number) => {
    const dialog = ref.current
    if (closingDisabled || !dialog?.open || closing.current) return
    closing.current = true
    afterClose.current = notify
    onDismiss?.()
    if (swipeDuration === 0 || window.matchMedia('(prefers-reduced-motion: reduce)').matches) closeDialog(dialog)
    else {
      if (swipeDuration !== undefined) dialog.style.setProperty('--sheet-close-duration', `${swipeDuration}ms`)
      dialog.classList.add('closing')
    }
  }
  const close = () => closeAfter()
  // Focus stays inside until native close. Block activation and direct form submissions during exit.
  function blockClosingAction(event: SyntheticEvent) {
    if (!closing.current) return
    event.preventDefault()
    event.stopPropagation()
  }

  const backdrop = useBackdropDismiss(close)
  const swipeHeader = {
    onPointerDown(event: PointerEvent<HTMLDivElement>) {
      const dialog = ref.current
      if (closingDisabled || !dialog || closing.current || !event.isPrimary ||
        event.pointerType !== 'touch' || !window.matchMedia('(max-width: 39.99rem)').matches ||
        (event.target instanceof Element && event.target.closest('button, a, input, select, textarea'))) return
      event.currentTarget.setPointerCapture(event.pointerId)
      // The sheet owns this drag. A native scroll gesture can suppress the next tap.
      event.currentTarget.addEventListener('touchmove', preventNativeSwipe, { passive: false })
      swipe.current = { id: event.pointerId, startY: event.clientY, y: event.clientY, time: event.timeStamp, velocity: 0 }
      dialog.classList.add('sheet-swiped', 'sheet-dragging')
    },
    onPointerMove(event: PointerEvent<HTMLDivElement>) {
      const drag = swipe.current
      if (!drag || drag.id !== event.pointerId) return
      const elapsed = event.timeStamp - drag.time
      if (elapsed > 0) drag.velocity = (event.clientY - drag.y) / elapsed
      drag.y = event.clientY
      drag.time = event.timeStamp
      ref.current?.style.setProperty('--sheet-drag-offset', `${Math.max(0, drag.y - drag.startY)}px`)
    },
    onPointerUp(event: PointerEvent<HTMLDivElement>) {
      const dialog = ref.current
      const drag = swipe.current
      if (!dialog || !drag || drag.id !== event.pointerId) return
      swipe.current = undefined
      event.currentTarget.removeEventListener('touchmove', preventNativeSwipe)
      dialog.classList.remove('sheet-dragging')
      const distance = event.clientY - drag.startY
      const quick = distance >= 24 && event.timeStamp - drag.time < 90 && drag.velocity > 0.65
      if (!closingDisabled && (quick || distance >= Math.min(dialog.offsetHeight * 0.35, 112))) {
        const remaining = dialog.offsetHeight - distance
        // A nearly finished drag should release the modal's input block immediately.
        dialog.style.setProperty('--sheet-drag-offset', `${distance}px`)
        closeAfter(undefined, remaining <= 24 ? 0 : Math.round(190 * remaining / dialog.offsetHeight))
      } else dialog.style.removeProperty('--sheet-drag-offset')
    },
    onLostPointerCapture(event: PointerEvent<HTMLDivElement>) {
      if (swipe.current?.id !== event.pointerId) return
      swipe.current = undefined
      event.currentTarget.removeEventListener('touchmove', preventNativeSwipe)
      ref.current?.classList.remove('sheet-dragging')
      ref.current?.style.removeProperty('--sheet-drag-offset')
    },
  }
  useLayoutEffect(() => {
    const dialog = ref.current
    if (dialog && !dialog.open) {
      closing.current = false
      closeHandled.current = false
      dialog.showModal()
      if (variant === 'compact') dialog.querySelector('input')?.focus()
      if (variant === 'route-loading') dialog.querySelector('h2')?.focus()
    }
  }, [variant])
  useNotificationDialog(ref, notificationSlot)
  const copy = useCopy()
  const dismissal = <button type="button" className="icon-button" aria-label={copy('Закрити вікно', 'Close dialog')} disabled={closingDisabled} onClick={close}><Icon name="close" /></button>
  return <dialog ref={ref} className={`sheet${variant ? ' sheet-' + variant : ''}${variant === 'route-loading' ? ' recovery-prompt' : ''}${blurBackdrop ? ' sheet-blurred' : ''}`} aria-labelledby={titleId}
    {...backdrop}
    onClickCapture={blockClosingAction}
    onSubmitCapture={blockClosingAction}
    onClose={(event) => {
      if (event.target === event.currentTarget) finishClose()
    }}
    onCancel={(event) => {
      if (event.target === event.currentTarget) { event.preventDefault(); close() }
    }}
    onAnimationEnd={(event) => {
      if (event.target === event.currentTarget && event.currentTarget.classList.contains('closing')) closeDialog(event.currentTarget)
    }}>
    <div className="sheet-grip sheet-swipe-zone" aria-hidden="true" {...swipeHeader} />
    {variant === 'route-loading' ? <>
      {emblem && <span className="entry-emblem"><Icon name={emblem} size={32} /></span>}
      <h2 id={titleId} tabIndex={-1}>{title}</h2>
    </> : variant === 'expense' ? <>
      <div className="sheet-header expense-sheet-intro sheet-swipe-zone" {...swipeHeader}>
        <div>
          <h2 id={titleId}>{title}</h2>
          <p><Icon name="people" size={17} /> <span>{context}</span></p>
        </div>
        {dismissal}
      </div>
    </> : <div className="sheet-header sheet-swipe-zone" {...swipeHeader}><div><h2 id={titleId}>{title}</h2>{context && <p className="sheet-context">{context}</p>}</div>{dismissal}</div>}
    <div className="notification-slot" ref={notificationSlot} />
    {variant === 'room-detail' ? <div className="room-detail-content" role={scrollLabel ? 'region' : undefined}
      aria-label={scrollLabel} tabIndex={scrollLabel ? 0 : undefined}>{children(close, closeAfter)}</div> : children(close, closeAfter)}
    {footer?.(close)}
  </dialog>
}

export function useLoadingPromptDelay(pending: boolean) {
  const [elapsed, setElapsed] = useState(false)
  useEffect(() => {
    if (!pending) {
      setElapsed(false)
      return
    }
    const timer = window.setTimeout(() => setElapsed(true), 1000)
    return () => window.clearTimeout(timer)
  }, [pending])
  return pending && elapsed
}

export function LoadingPrompt({ title, status, icon, cancel, actionLabel }: {
  title: string; status: string; icon: IconName; cancel: () => void; actionLabel?: string
}) {
  const copy = useCopy()
  return <Sheet title={title} variant="route-loading" emblem={icon} onClose={cancel}>
    {(close) => <>
      <p className="route-loading-status" role="status"><span className="spinner" aria-hidden="true" />{status}</p>
      <button className="button quiet recovery-cancel" type="button" onClick={close}>{actionLabel ?? copy('Скасувати', 'Cancel')}</button>
    </>}
  </Sheet>
}

export function ExpenseSkeleton({ label }: { label?: string }) {
  return <div className="surface expense-loading" role={label ? 'status' : undefined} aria-label={label}>
    <div className="skeleton" aria-hidden="true"><span /><span /><span /></div>
  </div>
}

export function RealHeader({ room = false, actions }: { room?: boolean; actions?: ReactNode }) {
  return <header className={`topbar${room ? ' room-topbar' : ''}`}>
    <div className="topbar-inner">
      <a href="/" className="brand"><img src="/brand/splitparty-mark.svg" alt="" width="32" height="32" /> <span>SplitParty</span></a>
      {actions}
    </div>
  </header>
}

export function RoomSkeleton() {
  return <main className="workspace workspace-room workspace-live-room room-skeleton" id="main" aria-hidden="true">
    <div className="room-header">
      <div className="skeleton"><span /><span /></div>
      <span className="illustration gathering-art" />
    </div>
    <div className="room-skeleton-actions"><span /><span /></div>
    <ExpenseSkeleton />
  </main>
}
