import { useEffect, useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { formatRoomTime } from '../transport/api'
import { useCopy } from '../localization/language'
import { Icon } from '../shared/ui/Icon'

export function RoomTime({ atMs }: { atMs: number }) {
  const copy = useCopy()
  const date = new Date(atMs)
  return <time dateTime={date.toISOString()}>{formatRoomTime(date, copy('uk-UA', 'en-GB'))}</time>
}

export function RoomClockTooltip({ label, content, caption, className = 'room-allowance-clock', urgent }: {
  label: string; content: ReactNode; caption?: string; className?: string; urgent?: boolean
}) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const tooltip = useRef<HTMLSpanElement>(null)
  function show() {
    if (trigger.current) tooltip.current?.showPopover({ source: trigger.current })
  }
  return <span className="room-clock-wrap" onPointerEnter={(event) => {
    if (event.pointerType === 'mouse') show()
  }} onPointerLeave={(event) => {
    if (event.pointerType === 'mouse' && !trigger.current?.matches(':focus-visible')) tooltip.current?.hidePopover()
  }}>
    <button ref={trigger} className={className} data-urgent={urgent || undefined} type="button" aria-label={label} aria-describedby={id} popoverTarget={id}
      onFocus={(event) => { if (event.currentTarget.matches(':focus-visible')) show() }}
      onBlur={(event) => { if (!event.currentTarget.parentElement?.matches(':hover')) tooltip.current?.hidePopover() }}
      onClick={(event) => {
        if (event.nativeEvent instanceof PointerEvent && event.nativeEvent.pointerType === 'mouse' &&
          tooltip.current?.matches(':popover-open')) event.preventDefault()
      }}>
      <Icon name="clock" size={16} />{caption && <span className="room-clock-caption">{caption}</span>}
    </button>
    <span ref={tooltip} className="room-clock-tooltip" id={id} popover="auto" role="tooltip">{content}</span>
  </span>
}

export function RoomExpiryBadge({ expiresAt }: { expiresAt: number }) {
  const copy = useCopy()
  const [now, setNow] = useState(Date.now)
  const remaining = Math.max(0, Math.ceil((expiresAt - now) / 60_000))
  const urgent = remaining <= 60

  useEffect(() => {
    let timer: number
    function tick() {
      window.clearTimeout(timer)
      const current = Date.now()
      setNow(current)
      const milliseconds = expiresAt - current
      if (milliseconds > 0) timer = window.setTimeout(tick, milliseconds % 60_000 || 60_000)
    }
    tick()
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [expiresAt])

  const hours = Math.floor(remaining / 60)
  const minutes = remaining % 60
  const label = remaining === 0 ? copy('Час вичерпано', 'Expired') :
    [hours && copy(`${hours} год`, `${hours} hr`), minutes && copy(`${minutes} хв`, `${minutes} min`)].filter(Boolean).join(' ')
  return <RoomClockTooltip label={copy('Час дії кімнати', 'Room expiry')} className="room-expiry-badge" urgent={urgent} caption={label}
    content={<>{copy('Кімната доступна до', 'Room available until')} <RoomTime atMs={expiresAt} />
      <span className="room-expiry-remaining">{remaining > 0 ? copy(`Залишилось ${label}`, `${label} left`) : label}</span>
    </>} />
}
