import { useId, useState } from 'react'
import { useCopy } from '../../localization/language'
import { Icon } from '../../shared/ui/Icon'
import { Sheet } from '../../shared/ui/Sheet'
import { RoomClockTooltip, RoomTime } from '../RoomClock'
import type { useCreationLimits } from './use-creation-limits'

function RoomLimitResetTime({ resetAt }: { resetAt: number }) {
  const copy = useCopy()
  return <>{copy('Ліміт оновиться', 'Limit resets')} <RoomTime atMs={resetAt * 1000} /></>
}

export function RoomCreationLimits({ guest, allowance, availability }: {
  guest: string | null | undefined
} & Pick<ReturnType<typeof useCreationLimits>, 'allowance' | 'availability'>) {
  const copy = useCopy()
  const [showRules, setShowRules] = useState(false)
  const countsId = useId()
  const personal = allowance.data
  const shared = availability.data
  const rules = [
    {
      title: copy('Твій ліміт', 'Your limit'),
      icon: 'person', tone: 'tone-lavender',
      counts: guest === null ? { remaining: 1, limit: 1 } : personal,
      reset: guest && personal?.remaining === 0 ? personal.resetAt : undefined,
      clock: copy('Коли оновиться твій ліміт', 'When your limit resets'),
      detail: copy('Одна кімната на 24 години від створення. Видалення не скорочує цей строк.',
        'You can create one room every 24 hours. Deleting it does not shorten the wait.'),
    },
    {
      title: copy('Нових кімнат сьогодні', 'New rooms today'),
      icon: 'people', tone: 'tone-sage',
      counts: shared?.remaining === undefined ? undefined : shared,
      reset: shared?.remaining === 0 ? shared.resetAt : undefined,
      clock: copy('Коли оновиться ліміт для всіх', 'When the shared limit resets'),
      detail: copy('Спільний ліміт створення кімнат для всіх організаторів. Щодня о 00:00 UTC весь ліміт відновлюється для всіх одночасно. Час оновлення показано в часовому поясі твого пристрою.',
        'All organizers share this room creation limit. It resets every day at midnight UTC. The reset time is shown in your local time zone.'),
    },
  ] as const

  return <div className="room-allowance">
    <div className="room-destination creation-limit-row">
      <span className="item-icon tone-peach"><Icon name="calendar" /></span>
      <div className="expense-limit-summary">
        <button className="creation-limit-trigger" type="button" aria-haspopup="dialog" aria-describedby={countsId}
          onClick={() => setShowRules(true)}>{copy('Ліміти створення:', 'Creation limits:')}</button>
        <span className="creation-limit-counts" id={countsId}>
          {rules.map(rule => rule.counts && <span key={rule.icon}
            className={`expense-limit-chip ${rule.tone}`} title={rule.reset ? undefined : rule.title}>
            {rule.reset ? <RoomClockTooltip label={rule.clock}
              content={<>{rule.title} · <RoomLimitResetTime resetAt={rule.reset} /></>} /> : <>
              <Icon name={rule.icon} size={15} />
              <span><span className="sr-only">{rule.title}: </span><b>{rule.counts.remaining}</b><small>/{rule.counts.limit}</small></span>
            </>}
          </span>)}
        </span>
      </div>
    </div>
    {showRules && <Sheet title={copy('Ліміти створення', 'Creation limits')} variant="compact" blurBackdrop onClose={() => setShowRules(false)}>
      {() => <div className="form-stack">
        <dl className="expense-limit-rules">{rules.map(rule => <div key={rule.icon}>
          <dt>
            <span className={`expense-limit-chip ${rule.tone}`}><Icon name={rule.icon} size={15} /></span>
            <span>{rule.title}</span>
            {rule.counts && <span className={`expense-rule-count ${rule.tone}`}>
              {copy(`Вільно ${rule.counts.remaining} із ${rule.counts.limit}`, `${rule.counts.remaining} of ${rule.counts.limit} available`)}
            </span>}
          </dt>
          <dd>{rule.detail}</dd>
          {rule.reset && <dd className="creation-limit-reset"><Icon name="clock" size={15} />
            <span><RoomLimitResetTime resetAt={rule.reset} /></span>
          </dd>}
        </div>)}</dl>
        {allowance.isError && <button className="button quiet" type="button" onClick={() => void allowance.refetch()}>
          {copy('Перевірити мій ліміт ще раз', 'Check my limit again')}
        </button>}
      </div>}
    </Sheet>}
  </div>
}
