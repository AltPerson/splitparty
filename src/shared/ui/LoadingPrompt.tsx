import { useEffect, useState } from 'react'
import { useCopy } from '../../localization/language'
import type { IconName } from './Icon'
import { Sheet } from './Sheet'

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
