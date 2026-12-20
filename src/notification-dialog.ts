import { createContext, useContext, useLayoutEffect } from 'react'
import type { RefObject } from 'react'

export type DialogHost = { element: HTMLDialogElement; slot: HTMLElement }
export const DialogRegistration = createContext<((host: DialogHost) => () => void) | null>(null)

export function useNotificationDialog(dialog: RefObject<HTMLDialogElement | null>, slot: RefObject<HTMLDivElement | null>, open = true) {
  const mount = useContext(DialogRegistration)
  useLayoutEffect(() => {
    const element = dialog.current
    if (!mount || !open || !element?.open || !slot.current) return
    const remove = mount({ element, slot: slot.current })
    element.addEventListener('close', remove, { once: true })
    return () => {
      element.removeEventListener('close', remove)
      remove()
    }
  }, [dialog, slot, mount, open])
}
