import { focusManager } from '@tanstack/react-query'

type VisibilityTarget = EventTarget & { readonly visibilityState: DocumentVisibilityState }

// A visible window can gain focus without a visibilitychange (two windows side by side).
// Leave focusManager's boolean unset so every later native focus can notify subscribers.
export function listenForQueryFocus(notify: () => void, page: VisibilityTarget, browser: EventTarget) {
  let pending: ReturnType<typeof setTimeout> | undefined
  const changed = () => {
    if (page.visibilityState === 'hidden') {
      clearTimeout(pending)
      pending = undefined
      notify()
    } else if (pending === undefined) {
      pending = setTimeout(() => { pending = undefined; notify() }, 0)
    }
  }
  page.addEventListener('visibilitychange', changed)
  browser.addEventListener('focus', changed)
  browser.addEventListener('pageshow', changed)
  return () => {
    clearTimeout(pending)
    page.removeEventListener('visibilitychange', changed)
    browser.removeEventListener('focus', changed)
    browser.removeEventListener('pageshow', changed)
  }
}

export function installQueryFocus() {
  focusManager.setEventListener(notify => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return
    return listenForQueryFocus(notify, document, window)
  })
}
