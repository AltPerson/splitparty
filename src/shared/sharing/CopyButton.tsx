import { useCopy } from '../../localization/language'
import { useId, useLayoutEffect, useRef, useState } from 'react'
import { useNotifications } from '../../notifications/NotificationProvider'
import { Icon } from '../ui/Icon'
import type { IconName } from '../ui/Icon'

export function CopyButton({ value, label, target, guest, expiresAt, primary, icon }: {
  value?: string; label: string; target: 'код' | 'посилання'; guest?: string; expiresAt?: number
  primary?: boolean; icon?: IconName
}) {
  const copy = useCopy()
  const { scope } = useNotifications()
  const button = useRef<HTMLButtonElement>(null)
  const version = useRef(0)
  const copying = useRef(false)
  const timer = useRef<number | undefined>(undefined)
  const [result, setResult] = useState<'failed' | number>()
  const [pending, setPending] = useState(false)
  const copied = !pending && typeof result === 'number'
  const description = useId()
  useLayoutEffect(() => {
    setResult(undefined)
    copying.current = false
    setPending(false)
    return () => {
      version.current += 1
      window.clearTimeout(timer.current)
      timer.current = undefined
    }
  }, [value, guest, expiresAt])

  async function copyToClipboard() {
    if (!value || copying.current || copied || timer.current !== undefined ||
      (expiresAt !== undefined && expiresAt <= Date.now())) return
    copying.current = true
    setPending(true)
    const attempt = ++version.current
    const inScope = scope(guest)
    const dialog = button.current?.closest('dialog')
    let success = false
    try {
      await navigator.clipboard.writeText(value)
      success = true
    } catch { /* The selectable original remains available for manual copy. */ }
    if (version.current !== attempt) return
    copying.current = false
    setPending(false)
    if (!inScope() || !dialog?.open || dialog.classList.contains('closing') ||
      (expiresAt !== undefined && expiresAt <= Date.now())) return
    setResult(success ? attempt : 'failed')
    if (success) timer.current = window.setTimeout(() => {
      timer.current = undefined
      setResult(undefined)
    }, 1000)
  }

  return <div className="copy-action">
    <div className="copy-action-control">
      <button ref={button} className={`button ${primary ? 'primary' : 'soft'} copy-action-button`} type="button"
        disabled={!value} aria-busy={pending || undefined} aria-disabled={pending || copied || undefined}
        aria-label={label} aria-describedby={result === 'failed' ? description : undefined}
        data-copied={copied || undefined} onClick={() => void copyToClipboard()}>
        <span className="copy-action-label" aria-hidden="true">{icon && <Icon name={icon} size={16} />}{label}</span>
      </button>
      {copied && <span className="copy-action-confirmation" aria-hidden="true"><Icon name="check" size={16} /> {copy("Скопійовано", "Copied")}</span>}
    </div>
    <span role="status" className="sr-only">{copied &&
      <span key={result}>{target === 'код' ? copy("Код скопійовано.", "Code copied.") : copy("Посилання скопійовано.", "Link copied.")}</span>}</span>
    <div role="status" id={description}>{result === 'failed' &&
      <p className="field-error copy-action-error">{copy(
        `Не вдалося скопіювати. Виділи ${target} і скопіюй вручну.`,
        `Could not copy. Select the ${target === 'код' ? 'code' : 'link'} and copy it manually.`,
      )}</p>}</div>
  </div>
}
