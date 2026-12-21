import { useRef } from 'react'
import type { MouseEvent, PointerEvent } from 'react'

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
