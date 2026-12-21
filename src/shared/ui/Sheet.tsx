import { useId, useLayoutEffect, useRef } from 'react'
import type { PointerEvent, ReactNode, SyntheticEvent } from 'react'
import { useCopy } from '../../localization/language'
import { useNotificationDialog } from '../../notifications/notification-dialog'
import { useBackdropDismiss } from '../hooks/use-backdrop-dismiss'
import { Icon, type IconName } from './Icon'

function preventNativeSwipe(event: TouchEvent) {
  if (event.cancelable) event.preventDefault()
}

export function Sheet({ title, children, onClose, onDismiss, variant, context, scrollLabel, closingDisabled = false, emblem, blurBackdrop, footer }: {
  title: string; children: (close: () => void, closeAfter: (notify: () => void) => void) => ReactNode; onClose: () => void
  onDismiss?: () => void
  variant?: 'expense' | 'compact' | 'picker' | 'room-detail' | 'route-loading'; context?: ReactNode; closingDisabled?: boolean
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
    </> : <div className={`sheet-header${variant === 'expense' ? ' expense-sheet-intro' : ''} sheet-swipe-zone`} {...swipeHeader}>
      <div>
        <h2 id={titleId}>{title}</h2>
        {context && <p className={variant === 'expense' ? undefined : 'sheet-context'}>{context}</p>}
      </div>
      {dismissal}
    </div>}
    <div className="notification-slot" ref={notificationSlot} />
    {variant === 'room-detail' ? <div className="room-detail-content" role={scrollLabel ? 'region' : undefined}
      aria-label={scrollLabel} tabIndex={scrollLabel ? 0 : undefined}>{children(close, closeAfter)}</div> : children(close, closeAfter)}
    {footer?.(close)}
  </dialog>
}
