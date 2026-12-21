import { useLayoutEffect, useRef, useState } from 'react'
import type { PointerEvent } from 'react'
import { useCopy } from '../localization/language'
import { Icon } from '../shared/ui/Icon'
import { Sheet } from '../shared/ui/Sheet'
import './guide.css'

export function GuideNotice({ onClose }: { onClose: () => void }) {
  const copy = useCopy()
  const [{ step, direction }, setPosition] = useState<{ step: number; direction?: 'next' | 'back' }>({ step: 0 })
  const slide = useRef<HTMLElement>(null)
  const backButton = useRef<HTMLButtonElement>(null)
  const nextButton = useRef<HTMLButtonElement>(null)
  const swipe = useRef<{ id: number; x: number; y: number } | undefined>(undefined)
  const slides = [
    {
      title: copy('Витрати без плутанини', 'Shared expenses, made simple'),
      text: copy('Створи кімнату, додай спільні витрати й переглянь, хто кому скільки має переказати.',
        'Create a room, add shared expenses and see who owes whom.'),
      diagram: <div className="guide-flow">
        <span className="tone-lavender"><Icon name="people" />{copy('Кімната', 'Room')}</span>
        <Icon name="arrow" size={14} />
        <span className="tone-peach"><Icon name="basket" />{copy('Витрати', 'Expenses')}</span>
        <Icon name="arrow" size={14} />
        <span className="tone-sage"><Icon name="wallet" />{copy('Розрахунок', 'Balances')}</span>
      </div>,
    },
    {
      title: copy('Створи кімнату або приєднайся', 'Create or join a room'),
      text: copy('Натисни «Створити кімнату», вибери валюту й укажи назву кімнати та свій нікнейм. Або приєднайся за посиланням чи кодом.',
        'Select “Create a room”, choose a currency and enter a room name and nickname. Or join with a link or code.'),
      diagram: <div className="guide-example">
        <div className="guide-example-row tone-peach"><Icon name="plus" size={17} /><strong>{copy('Створити кімнату', 'Create a room')}</strong></div>
        <div className="guide-example-row"><span>{copy('Вечеря з друзями', 'Dinner with friends')}</span><b>UAH</b></div>
        <div className="guide-example-row tone-lavender"><Icon name="enter" size={17} /><strong>{copy('Приєднатися до кімнати', 'Join a room')}</strong></div>
      </div>,
    },
    {
      title: copy('Запроси друзів', 'Invite your friends'),
      text: copy('Натисни «Запросити друзів», щоб поділитися посиланням чи QR-кодом. Через «Додати людину» можна підготувати вільний профіль до її вступу.',
        'Use “Invite friends” to share a link or QR code. Use “Add a person” to prepare an unclaimed profile before they join.'),
      diagram: <div className="guide-example">
        <div className="guide-example-row tone-sage"><Icon name="link" size={17} /><strong>{copy('Запросити друзів', 'Invite friends')}</strong><b>QR</b></div>
        <div className="guide-example-row"><Icon name="addPerson" size={17} /><strong>{copy('Додати людину', 'Add a person')}</strong></div>
      </div>,
    },
    {
      title: copy('Додай витрату', 'Add an expense'),
      text: copy('Натисни «Додати витрату» й укажи назву, суму, хто заплатив і хто ділить витрату.',
        'Select “Add an expense” and enter the name, amount, who paid and who shares the expense.'),
      diagram: <div className="guide-example">
        <div className="guide-example-row tone-peach"><Icon name="basket" size={17} /><strong>{copy('Піца', 'Pizza')}</strong><b>300 ₴</b></div>
        <div className="guide-example-row"><Icon name="person" size={17} /><span>{copy('Хто оплатив?', 'Who paid?')}</span></div>
        <div className="guide-example-row"><Icon name="people" size={17} /><span>{copy('Хто ділить витрату?', 'Who shares this expense?')}</span></div>
      </div>,
    },
    {
      title: copy('Перевір підрахунок', 'Review the settlement'),
      text: copy('Організатор натискає «Порахувати всі», а інші учасники — «Переглянути підрахунок». Кімната доступна до 24 годин від створення. Перевір суми й переказуй гроші поза сайтом.',
        'The organizer uses “Settle all”; other members can use “Review settlement”. Check the amounts and settle up outside the app. Rooms are available for up to 24 hours after creation.'),
      diagram: <div className="guide-example">
        <div className="guide-example-row tone-sage">
          <span className="guide-transfer-person"><Icon name="person" size={17} />{copy('Переказує', 'Sends')}</span>
          <Icon name="arrow" size={17} />
          <span className="guide-transfer-person"><Icon name="person" size={17} />{copy('Отримує', 'Receives')}</span>
          <b>150 ₴</b>
        </div>
        <div className="guide-example-row tone-lavender"><Icon name="calculator" size={17} /><strong>{copy('Переглянути підрахунок', 'Review settlement')}</strong></div>
      </div>,
    },
    {
      title: copy('Взаємні борги', 'How mutual debts are offset'),
      text: copy('Після фінального підрахунку SplitParty автоматично зараховує взаємні борги між двома людьми, а результат показує в «Мої розрахунки». Якщо ти маєш переказати Олі 150 ₴, а вона тобі 50 ₴, тобі лишається переказати їй 100 ₴.',
        'After the final settlement, SplitParty automatically offsets debts between two people and shows the result in “My balances”. If you owe Olya 150 ₴ and she owes you 50 ₴, you only need to send her 100 ₴.'),
      diagram: <div className="guide-example">
        <div className="guide-example-row"><span>{copy('Я', 'Me')}</span><Icon name="arrow" size={17} />{copy('Оля', 'Olya')}<b>150 ₴</b></div>
        <div className="guide-example-row"><span>{copy('Оля', 'Olya')}</span><Icon name="arrow" size={17} />{copy('Я', 'Me')}<b>50 ₴</b></div>
        <div className="guide-example-row tone-sage"><span>{copy('Я', 'Me')}</span><Icon name="arrow" size={17} />{copy('Оля', 'Olya')}<b>100 ₴</b></div>
      </div>,
    },
  ]
  const { title, text, diagram } = slides[step]
  const last = step === slides.length - 1

  function move(direction: 'next' | 'back') {
    const next = step + (direction === 'next' ? 1 : -1)
    if (next < 0 || next >= slides.length) return
    setPosition({ step: next, direction })
    if (next === 0 && document.activeElement === backButton.current) nextButton.current?.focus()
  }

  function finishSwipe(event: PointerEvent<HTMLElement>, complete: boolean) {
    const start = swipe.current
    if (!start || start.id !== event.pointerId) return
    swipe.current = undefined
    event.currentTarget.removeAttribute('data-dragging')
    event.currentTarget.style.removeProperty('--guide-drag-offset')
    const x = event.clientX - start.x
    const y = event.clientY - start.y
    if (complete && Math.abs(x) >= Math.max(42, 1.3 * Math.abs(y))) move(x < 0 ? 'next' : 'back')
  }

  useLayoutEffect(() => {
    slide.current?.parentElement?.scrollTo(0, 0)
  }, [step])

  return <Sheet title={copy('Як користуватися', 'How to use')} variant="room-detail" onClose={onClose}
    scrollLabel={copy('Крок довідки', 'Guide step')}
    footer={close => <div className="guide-navigation">
      <div className="guide-progress">
        <p className="sr-only" role="status" aria-atomic="true">
          {copy(`Крок ${step + 1} із ${slides.length}. ${title}`, `Step ${step + 1} of ${slides.length}. ${title}`)}
        </p>
        <span aria-hidden="true">{step + 1} / {slides.length}</span>
        <div className="guide-dots" aria-hidden="true">
          {slides.map(({ title }, index) => <span key={title} data-current={step === index || undefined} />)}
        </div>
      </div>
      <div className="guide-actions">
        <button className="button quiet" ref={backButton} type="button" disabled={step === 0}
          onClick={() => move('back')}>{copy('Назад', 'Back')}</button>
        <button className="button primary" ref={nextButton} type="button"
          onClick={() => { if (last) close(); else move('next') }}>
          {last ? copy('Готово', 'Done') : copy('Далі', 'Next')}
          <Icon name={last ? 'check' : 'arrow'} size={16} />
        </button>
      </div>
    </div>}>
    {() => <article key={step} className="guide-slide" data-direction={direction} ref={slide}
      onPointerDown={event => {
        if (event.pointerType === 'touch' && event.isPrimary) {
          swipe.current = { id: event.pointerId, x: event.clientX, y: event.clientY }
        }
      }}
      onPointerMove={event => {
        const start = swipe.current
        if (!start || start.id !== event.pointerId) return
        const x = event.clientX - start.x
        if (Math.abs(x) < Math.max(8, 1.3 * Math.abs(event.clientY - start.y))) return
        const atEnd = x < 0 ? last : step === 0
        event.currentTarget.setAttribute('data-dragging', '')
        event.currentTarget.style.setProperty('--guide-drag-offset', `${x * (atEnd ? .08 : .28)}px`)
      }}
      onPointerUp={event => finishSwipe(event, true)}
      onPointerCancel={event => finishSwipe(event, false)}>
      <h3>{title}</h3>
      <p>{text}</p>
      <div className="guide-diagram" aria-hidden="true">{diagram}</div>
    </article>}
  </Sheet>
}
