import { roomCurrencies } from '../domain/room-currency'
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useCopy, useLanguage } from './language'
import { ParticipantNameField } from './participant-name-field'
import type { FormEvent, ReactNode, Ref } from 'react'
import { expenseDescription, maxExpenseAmount } from '../domain/expense-input'
import { newParticipantName, participantName } from '../domain/room-names'
import { expenseAllocation, legacyAllocationPolicy, newAllocationPolicy } from '../domain/settlement'
import type { Expense } from '../domain/settlement'
import { art, participantLabel, formatAmount } from './demo'
import { participantCount } from './participant-count'
import { useRoomMoney, useRoomCurrency } from './room-currency'
import type { DemoPerson, ExpenseDraft, ExpenseValues } from './demo'
import { Empty, Icon, PayerLabel, PurchaseIcon, Sheet } from './ui'

type ExpenseCardData = ExpenseDraft & { id: string; round?: number | string }
type AddPerson = (name: string) => DemoPerson | Promise<DemoPerson>

function splitShare(expense: Expense, allocation: ReturnType<typeof expenseAllocation>) {
  const legacy = expense.allocationPolicy === legacyAllocationPolicy
  const approximate = allocation.remainder !== 0 && (legacy || allocation.base > 0)
  const share = allocation.base + Number(legacy && allocation.remainder * 2 >= allocation.shares.length)
  return { share, approximate }
}

function RoundingNote({ text, viewerPaid }: { text: ReactNode; viewerPaid: boolean }) {
  const copy = useCopy()
  const coffee = viewerPaid
    ? copy("Копійки — за мною. Може, хтось закине на каву 😌", "I’ll cover the rounding. Coffee is optional 😌")
    : copy("Копійки — за платником, кава — за вами 😉", "The payer covers the rounding. Coffee is on you 😉")
  return <span className="expense-rounding-note">
    <span className="rounding-coffee" aria-hidden="true">☕️</span>
    <span className="rounding-copy">{text} {coffee}</span>
  </span>
}

const noTransfers = ['Переказів немає — усю суму покриває платник.', 'No transfers needed. The payer covers the entire amount.'] as const

export function Expenses<T extends ExpenseCardData>({ empty, closed, expenses, roster, viewer, onInvite, onAdd, onCalculate, onOpen, onDelete, canEdit, addDisabled, calculateBlocked, allForCalculation, calculateLabel, headingAction, emptyState }: {
  empty: boolean; closed: boolean; expenses: T[]; roster: DemoPerson[]; viewer: string
  onInvite?: () => void; onAdd: () => void; onCalculate?: (expenses: T[]) => void; onOpen: (id: string) => void
  canEdit?: (expense: T) => boolean
  onDelete?: (expense: T) => void
  addDisabled?: boolean
  calculateBlocked?: boolean
  allForCalculation?: boolean
  calculateLabel?: string
  headingAction?: ReactNode
  emptyState?: ReactNode
}) {
  const copy = useCopy()
  const [selected, setSelected] = useState<string[]>([])
  const pending = empty ? [] : expenses.filter(({ round }) => round === undefined)
  const selection = allForCalculation ? pending : pending.filter(({ id }) => selected.includes(id))
  const allSelected = selection.length === pending.length

  return <section className="expense-section" aria-label={copy('Список витрат', 'Expense list')}>
    {!pending.length && headingAction}
    {pending.length > 0 ? <section className="expense-group" aria-labelledby="pending-expenses-title">
      <div className="expense-group-heading">
        <div className="expense-heading-count"><h2 id="pending-expenses-title">{copy('Ще не пораховані', 'Unsettled expenses')}</h2><span className="expense-count">{pending.length}</span></div>
        {headingAction}
        {!closed && onCalculate && !allForCalculation && pending.length > 1 && <button className="button quiet expense-select-all" type="button"
          onClick={() => setSelected(allSelected ? [] : pending.map(({ id }) => id))}>
          {allSelected ? copy("Зняти всі", "Clear all") : copy("Вибрати всі", "Select all")}
        </button>}
      </div>
      <ul className="list expense-list pending-expense-list" tabIndex={0} aria-labelledby="pending-expenses-title">{pending.map((expense) => {
        const editable = !closed && (canEdit?.(expense) ?? true)
        return <ExpenseCard key={expense.id} expense={expense} roster={roster} viewer={viewer}
          editable={editable} selection={closed || !onCalculate || allForCalculation ? undefined : {
            checked: selected.includes(expense.id),
            toggle: (checked) => setSelected((current) => checked ? [...current, expense.id] : current.filter((id) => id !== expense.id)),
          }}
          onOpen={editable || closed ? () => onOpen(expense.id) : undefined}
          onDelete={editable && onDelete ? () => onDelete(expense) : undefined} />
      })}</ul>
    </section> : emptyState ?? (empty ? <Empty image={art.emptyExpenses} title={copy("Поки немає витрат", "No expenses yet")}>
      {onInvite && <button className="button navigation-action" type="button" onClick={onInvite}><Icon name="link" /> {copy("Запросити друзів", "Invite friends")} <Icon name="chevron" size={16} /></button>}
    </Empty> : <p className="muted pending-empty">{copy("Усі витрати пораховані.", "All expenses are settled.")}</p>)}
    {!closed && <div className="expense-group-action">
      <button className="button soft add-expense" type="button" aria-haspopup="dialog" onClick={onAdd} disabled={addDisabled}><Icon name="plus" /> {copy('Додати витрату', 'Add an expense')}</button>
      <button className="button primary" type="button" aria-haspopup={onCalculate ? 'dialog' : undefined} disabled={!onCalculate || calculateBlocked || selection.length === 0}
        onClick={() => onCalculate?.(selection)}><Icon name={selection.length ? 'calculator' : 'lock'} />
        <span className={!allForCalculation ? 'expense-action-label' : 'expense-action-label expense-action-preview'}>
          {calculateLabel ?? copy('Порахувати', 'Settle expenses')}{!allForCalculation && selection.length > 0 && <> <span className="expense-action-count" aria-hidden="true">({selection.length})</span></>}
        </span>
      </button>
    </div>}
  </section>
}

export function CalculationPreview({ expenses, roster, viewer, all, summaryRef }: {
  expenses: readonly ExpenseCardData[]; roster: DemoPerson[]; viewer: string; all?: boolean; summaryRef?: Ref<HTMLParagraphElement>
}) {
  const money = useRoomMoney()
  const copy = useCopy()
  return <>
    <p className="confirm-total" ref={summaryRef} tabIndex={summaryRef ? -1 : undefined}>{all ? copy("Усі витрати", "All expenses") : copy("Вибрані витрати", "Selected expenses")} · {expenses.length}<strong className="money">{copy("Разом", "Total")} {money(expenses.reduce((sum, expense) => sum + expense.amount, 0))}</strong></p>
    <ul className="list expense-list confirm-items" tabIndex={0} aria-label={all ? copy("Усі витрати", "All expenses") : copy("Вибрані витрати", "Selected expenses")}>{expenses.map((expense) =>
      <ExpenseCard key={expense.id} expense={expense} roster={roster} viewer={viewer} preview />)}</ul>
  </>
}

export function ExpenseHistory({ expenses, roster, viewer }: {
  expenses: ExpenseCardData[]; roster: DemoPerson[]; viewer: string
}) {
  return <ul className="list expense-list">{expenses.map((expense) =>
    <ExpenseCard key={expense.id} expense={expense} roster={roster} viewer={viewer} />)}</ul>
}

function ExpenseCard({ expense, roster, viewer, selection, onOpen, onDelete, editable = false, preview = false }: {
  expense: ExpenseCardData; roster: DemoPerson[]; viewer: string
  onDelete?: () => void
  selection?: { checked: boolean; toggle: (checked: boolean) => void }; onOpen?: () => void; preview?: boolean; editable?: boolean
}) {
  const money = useRoomMoney()
  const copy = useCopy()
  const language = useLanguage()
  const allocation = expenseAllocation(expense)
  const { shares } = allocation
  const { share, approximate } = splitShare(expense, allocation)
  const shareLabel = `${approximate ? '≈' : copy("По", "Each")} ${money(share)}`
  const payer = roster.find(({ id }) => id === expense.payerId)
  const payerIncluded = expense.consumerIds.includes(expense.payerId)
  const viewerPaid = expense.payerId === viewer
  const payerInclusion = payerIncluded
    ? (viewerPaid ? copy("включно зі мною", "including me") : copy("разом із платником", "including the payer"))
    : (viewerPaid ? copy("без мене", "excluding me") : copy("без платника", "excluding the payer"))
  const openButton = onOpen && <button className={`button expense-edit${editable ? '' : ' inline-action'}`} type="button" aria-haspopup="dialog"
    aria-label={`${editable ? copy("Редагувати витрату", "Edit expense") : copy("Переглянути", "View")}: ${expense.description}`} onClick={onOpen}>
    <Icon name={editable ? 'edit' : 'chevron'} size={editable ? 18 : 17} />{!editable && <span>{copy("Деталі", "Details")}</span>}
  </button>
  return <li className="surface expense-card expense-card-transfer">
    {selection && <input className="expense-card-select" type="checkbox" aria-label={copy(`Вибрати для підрахунку: ${expense.description}`, `Select for settlement: ${expense.description}`)}
      checked={selection.checked} onChange={(event) => selection.toggle(event.target.checked)} />}
    <div className="expense-card-heading">
      <PurchaseIcon />
      <div className="expense-identity">
        <h3>{expense.description}</h3>
        <p className="expense-payer"><PayerLabel id={expense.payerId} viewer={viewer} profile={payer} /></p>
      </div>
      {onDelete ? <div className="expense-card-actions">
        {openButton}
        <button className="button expense-edit expense-card-delete" type="button" aria-haspopup="dialog"
          title={copy("Видалити витрату", "Delete expense")} aria-label={copy(`Видалити витрату: ${expense.description}`, `Delete expense: ${expense.description}`)} onClick={onDelete}>
          <Icon name="trash" size={18} />
        </button>
      </div> : openButton}
      <strong className="money expense-amount">{money(expense.amount)}</strong>
      {selection && <span className="expense-check" aria-hidden="true">{selection.checked && <Icon name="check" size={16} />}</span>}
    </div>
    <div className="expense-card-meta expense-split-overview">
      <p className="expense-split">
        <Icon name="people" size={16} /><span>{participantCount(shares.length, language)} · {payerInclusion}</span>
      </p>
      <p className="expense-split-portion"><strong>{shareLabel}</strong></p>
    </div>
    <ExpenseShares payerId={expense.payerId} roster={roster} viewer={viewer} allocation={allocation} showTransfers expandAll={preview} />
  </li>
}

function ExpenseParticipants({ label, count, anchor, commonAmount, children }: {
  label: string; count: number; anchor?: string; commonAmount?: number; children: ReactNode
}) {
  const money = useRoomMoney()
  const copy = useCopy()
  const id = useId()
  const close = useRef<HTMLButtonElement>(null)
  return <>
    <button className="button quiet show-shares" type="button" aria-haspopup="dialog" popoverTarget={id}>
      {label} <Icon name="down" size={15} />
    </button>
    <div id={id} className="expense-participants-popover surface" popover="auto" role="dialog" aria-labelledby={`${id}-title`}
      data-anchored={anchor ? '' : undefined} style={anchor ? { positionAnchor: anchor } : undefined}
      onToggle={(event) => { if (event.newState === 'open') close.current?.focus({ preventScroll: true }) }}>
      <div className="expense-participants-header">
        <h4 id={`${id}-title`}>{copy("Учасники (", "People (")}{count})</h4>
        <button ref={close} type="button" className="icon-button" aria-label={copy("Закрити список учасників", "Close participant list")} popoverTarget={id} popoverTargetAction="hide">
          <Icon name="close" size={16} />
        </button>
      </div>
      {commonAmount !== undefined && <p className="expense-participants-summary">
        {copy("Кожен переказує", "Each person sends")} <strong className="money">{money(commonAmount)}</strong>
      </p>}
      <ul className="list share-list expense-participants-list" aria-label={copy("Частки витрати", "Expense shares")} tabIndex={0}>{children}</ul>
    </div>
  </>
}

function ExpenseShares({ payerId, roster, viewer, allocation, expandAll = false, showTransfers = false }: {
  payerId: string; roster: DemoPerson[]; viewer: string; allocation: ReturnType<typeof expenseAllocation>
  expandAll?: boolean; showTransfers?: boolean
}) {
  const money = useRoomMoney()
  const currency = roomCurrencies[useRoomCurrency()]
  const copy = useCopy()
  const language = useLanguage()
  const transferAnchor = `--expense-flow-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
  const { shares, covered } = allocation
  const otherShares = shares.filter(({ participantId }) => participantId !== payerId)
  const payable = otherShares.filter(({ amount }) => amount > 0)
  const hasTransfers = showTransfers && payable.length > 0
  const candidates = hasTransfers ? otherShares : shares
  const hasPreview = !expandAll && candidates.length > (hasTransfers ? 4 : 5)
  const priority = candidates.filter(({ participantId }) => participantId === viewer || participantId === payerId)
  const preview = new Set(priority)
  for (const share of candidates) {
    if (preview.size === 4) break
    preview.add(share)
  }
  const shown = hasPreview ? candidates.filter((share) => preview.has(share)) : candidates
  const payerShare = shares.find(({ participantId }) => participantId === payerId)
  const name = (id: string) => participantLabel(id, viewer, roster.find((profile) => profile.id === id), language)
  const rounding = covered > 0 && <RoundingNote text={allocation.base === 0 ? copy(...noTransfers) :
    <>{copy(`${covered} ${currency.fraction} округлення`, `Rounding: ${covered} ${currency.fractionEn}`)} {payerId === viewer ? copy("покриваю Я", "covered by me") : <>{copy("покриває", "covered by")} <bdi>{name(payerId)}</bdi></>}.</>}
    viewerPaid={payerId === viewer} />
  const shareRows = (entries: typeof shares, showAmounts = true) => entries.map(({ participantId, amount }) =>
    <li key={participantId} className={participantId === viewer && payerId !== viewer ? 'share-self' : undefined}>
      <span dir="auto">{name(participantId)}</span>
      {showAmounts && <strong className="money">{money(amount)}</strong>}
    </li>)
  if (hasTransfers) {
    const senders = shown.filter(({ amount }) => amount > 0)
    const zeroShares = shown.filter(({ amount }) => amount === 0)
    const commonAmount = payable.every(({ amount }) => amount === payable[0].amount) ? payable[0].amount : undefined
    const participantsAmount = payable.length === candidates.length ? commonAmount : undefined
    const expenseHasEqualShares = shares[0].amount === shares[shares.length - 1].amount
    const total = payable.reduce((sum, { amount }) => sum + amount, 0)
    return <div className="expense-transfer-flow" style={hasPreview ? { anchorName: transferAnchor } : undefined}>
      <div className="expense-flow-people">
        <p className="expense-flow-label"><span className="expense-flow-verb">{payable.length === 1 ? copy("Переказує", "Sends") : copy("Переказують", "Send")}</span>
          {payable.length > 1 && ` (${payable.length})`}
          {commonAmount !== undefined && <> {payable.length > 1 && copy("по\u00a0", "each\u00a0")}<strong className="money">{money(commonAmount)}</strong></>}
        </p>
        <div>
          <ul className="list expense-flow-senders" aria-label={copy("Хто переказує за витрату", "People sending money")}>
            {senders.map(({ participantId, amount }) => <li key={participantId} className={participantId === viewer ? 'share-self' : undefined}>
              <span dir="auto">{name(participantId)}</span>
              {commonAmount === undefined && <strong className="money">{money(amount)}</strong>}
            </li>)}
          </ul>
          {zeroShares.length > 0 && <p className="expense-flow-zero">{copy("Без переказу ·", "No transfer ·")} {zeroShares.map(({ participantId }, index) =>
            <span key={participantId}>{index > 0 && ', '}<bdi>{name(participantId)}</bdi></span>)}</p>}
        </div>
        {hasPreview && <ExpenseParticipants label={copy(`Ще ${participantCount(candidates.length - shown.length)}`, `${participantCount(candidates.length - shown.length, 'en')} more`)} count={candidates.length}
          anchor={transferAnchor} commonAmount={participantsAmount}>
          {shareRows(candidates, participantsAmount === undefined)}
        </ExpenseParticipants>}
      </div>
      <div className="expense-flow-direction" aria-hidden="true" />
      <div className="expense-flow-recipient">
        <p className="expense-flow-label">{copy("Отримує", "Receives")} <strong className="money">{money(total)}</strong></p>
        <span className="expense-flow-recipient-name" dir="auto">{name(payerId)}</span>
        {!expenseHasEqualShares && payerShare && <small className="expense-flow-own-share">{copy("Своя частка", "Own share")} <span className="money">{money(payerShare.amount)}</span></small>}
      </div>
      {rounding}
    </div>
  }
  if (showTransfers && covered > 0 && allocation.base === 0) {
    return <div className="expense-transfer-flow expense-transfer-zero">{rounding}</div>
  }
  return <div className="expense-shares">
    {showTransfers && <p className="expense-flow-zero">{copy("Переказ не потрібен", "No transfer needed")}</p>}
    <ul className="list share-list" aria-label={copy("Частки витрати", "Expense shares")}>{shareRows(shown)}</ul>
    {hasPreview && <ExpenseParticipants label={copy("Показати всіх", "Show everyone")} count={candidates.length}>{shareRows(candidates)}</ExpenseParticipants>}
    {rounding}
  </div>
}

export function ExpenseBreakdown({ expense, roster, viewer }: { expense: ExpenseDraft; roster: DemoPerson[]; viewer: string }) {
  return <div className="expense-breakdown">
    <p><PayerLabel id={expense.payerId} viewer={viewer} profile={roster.find(({ id }) => id === expense.payerId)} /></p>
    <ExpenseShares payerId={expense.payerId} roster={roster} viewer={viewer} allocation={expenseAllocation(expense)} expandAll />
  </div>
}

function isPickerOption(person: DemoPerson, selected: readonly string[]) {
  return !person.departed || selected.includes(person.id)
}

function ParticipantPicker({ roster, viewer, mode, selected, onSelect, onAdded, onAddPerson, onClose, allowAddPayer, readOnly,
  reviewingAddition, profileLimitReached, rosterNotice }: {
  roster: DemoPerson[]; viewer: string; mode: 'payer' | 'consumers'; selected: string[]
  onSelect: (selection: string[]) => void
  onAdded: (id: string) => void
  onAddPerson?: AddPerson
  onClose: () => void
  allowAddPayer?: boolean
  readOnly?: boolean
  reviewingAddition?: boolean
  profileLimitReached?: boolean
  rosterNotice?: string
}) {
  const language = useLanguage()
  const copy = useCopy()
  const [adding, setAdding] = useState(false)
  const [personAdded, setPersonAdded] = useState(false)
  const [search, setSearch] = useState('')
  const grid = useRef<HTMLDivElement>(null)
  const addedId = useRef<string | null>(null)
  const multiple = mode === 'consumers'
  const title = multiple ? copy("Хто ділить витрату?", "Who shares this expense?") : copy("Хто оплатив?", "Who paid?")
  const query = roster.length > 8 ? search.trim().normalize('NFC').toLocaleLowerCase('uk') : ''
  const matches = roster.filter((profile) => isPickerOption(profile, selected) && [profile.name, participantLabel(profile.id, viewer, profile, language)]
    .some((name) => name.normalize('NFC').toLocaleLowerCase('uk').includes(query)))
  const isVisible = (id: string) => matches.some((profile) => profile.id === id)

  useLayoutEffect(() => {
    const id = addedId.current
    if (adding || !id) return
    const input = grid.current?.querySelector<HTMLInputElement>(`input[value="${CSS.escape(id)}"]`)
    if (!input) return
    addedId.current = null
    input.labels?.[0]?.scrollIntoView({ block: 'nearest' })
  }, [adding, roster])

  return <>
    <Sheet variant="picker" title={title} onClose={onClose}>{(close) => <>
      {rosterNotice && <p role="status">{rosterNotice}</p>}
      {roster.length > 8 && <label className="field picker-search">{copy("Пошук за іменем", "Search by name")}
        <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} />
      </label>}
      {multiple && !readOnly && <div className="picker-tools">
        <button className="button quiet" type="button" onClick={() => onSelect([...new Set([...selected, ...matches.map(({ id }) => id)])])}>{query ? copy("Вибрати знайдених", "Select results") : copy("Вибрати всіх", "Select all")}</button>
        <button className="button quiet" type="button" onClick={() => onSelect(query ? selected.filter((id) => !isVisible(id)) : [])}>{query ? copy("Зняти вибір зі знайдених", "Clear results") : copy("Зняти всіх", "Clear all")}</button>
        {query && selected.some((id) => !isVisible(id)) && <button className="button quiet" type="button"
          onClick={() => onSelect([])}>{copy("Очистити весь вибір", "Clear selection")}</button>}
      </div>}
      <div className="picker-grid" role={multiple ? 'group' : 'radiogroup'} aria-label={title} ref={grid}>
        {matches.map((participant) => <label key={participant.id} className="choice">
          <input type={multiple ? 'checkbox' : 'radio'} name={mode} value={participant.id} checked={selected.includes(participant.id)} disabled={readOnly}
            onChange={(event) => onSelect(!multiple ? [participant.id] : event.target.checked ?
              [...selected, participant.id] : selected.filter((id) => id !== participant.id))} />
          <span><bdi>{participantLabel(participant.id, viewer, participant, language)}</bdi>{participant.departed && copy(" · Вже не в кімнаті", " · Left the room")}</span>
          <span className="choice-mark" aria-hidden="true"><Icon name="check" size={13} /></span>
        </label>)}
      </div>
      {matches.length === 0 && <p className="muted" role="status">{copy("Нікого не знайдено.", "No one found.")}</p>}
      <div className="picker-tools picker-footer">
        {onAddPerson && !readOnly && !profileLimitReached && (multiple || allowAddPayer) && <button className="button quiet" type="button" onClick={(event) => {
          event.currentTarget.focus()
          setPersonAdded(false)
          setAdding(true)
        }}>
          <Icon name="plus" size={18} /> {copy("Додати нову людину", "Add a new person")}
        </button>}
        <button className="button primary" type="button" onClick={close}>{copy("Готово", "Done")}</button>
      </div>
      {profileLimitReached && <p className="muted">{copy("Усі місця для профілів зайняті.", "All profile slots are full.")}</p>}
      <span role="status" className="sr-only">{personAdded && !adding ? copy("Людину додано.", "Person added.") : ''}</span>
    </>}</Sheet>
    {adding && onAddPerson && <AddParticipant roster={roster} readOnly={readOnly} reviewingAddition={reviewingAddition} onAdd={async (name) => {
      const member = await onAddPerson(name)
      setSearch('')
      addedId.current = member.id
      setPersonAdded(true)
      onAdded(member.id)
    }} onClose={() => setAdding(false)} />}
  </>
}

function SelectionSummary({ participants, viewer, onRemove }: {
  participants: DemoPerson[]; viewer: string; onRemove?: (id: string) => void
}) {
  const copy = useCopy()
  const language = useLanguage()
  return <span className="selection-summary">
    {participants.slice(0, 3).map((person) => {
      const label = participantLabel(person.id, viewer, person, language)
      return onRemove ? <button className="selection-person selection-remove" key={person.id} type="button"
        aria-label={copy(`Прибрати з витрати: ${label}`, `Remove from expense: ${label}`)} onClick={() => onRemove(person.id)}>{label}</button> :
        <span className="selection-person" key={person.id}>{label}</span>
    })}
    {participants.length > 3 && <small className="selection-person" aria-label={copy(`Ще людей: ${participants.length - 3}`, `${participants.length - 3} more people`)}>+{participants.length - 3}</small>}
  </span>
}

function AddParticipant({ roster, onAdd, onClose, readOnly, reviewingAddition }: {
  roster: DemoPerson[]
  onAdd: (name: string) => Promise<void>
  onClose: () => void
  readOnly?: boolean
  reviewingAddition?: boolean
}) {
  const copy = useCopy()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const writing = useRef(false)
  const input = useRef<HTMLInputElement>(null)
  async function submit(event: FormEvent<HTMLFormElement>, close: () => void) {
    event.preventDefault()
    if (writing.current || readOnly) return
    const value = input.current?.value ?? ''
    const name = newParticipantName(value)
    if (!name || (!reviewingAddition && roster.some((participant) => participantName(participant.name)?.normalized === name.normalized))) {
      setError(name ? copy("У кімнаті вже є людина з таким ім’ям.", "Someone in the room already has this name.") : value.trim() ? copy("Введи ім’я до 80 символів.", "Enter a name of up to 80 characters.") : copy("Введи ім’я.", "Enter a name."))
      input.current?.focus()
      return
    }
    writing.current = true
    setBusy(true)
    setError('')
    try { await onAdd(name.display); close() }
    catch (failure) { setError(failure instanceof Error ? failure.message : copy("Не вдалося додати людину.", "Could not add this person.")) }
    finally { writing.current = false; setBusy(false) }
  }
  return <Sheet variant="compact" title={copy("Як звати цю людину?", "What’s their name?")} onClose={onClose} closingDisabled={busy}>{(close) =>
    <form className="form-stack" noValidate onSubmit={(event) => void submit(event, close)}>
      <ParticipantNameField ref={input} name="participant-name" autoComplete="off" readOnly={busy || readOnly}
        aria-invalid={Boolean(error)} aria-describedby={error ? 'new-participant-error' : undefined}
        onChange={() => setError('')} />
      {error && <p className="field-error" id="new-participant-error" role="alert">{error}</p>}
      {readOnly && <p role="status">{copy("Зміни більше недоступні.", "Changes are no longer available.")}</p>}
      <button className="button primary" type="submit" disabled={busy || readOnly} aria-busy={busy || undefined}>{copy("Додати", "Add")}</button>
    </form>
  }</Sheet>
}

function readAmount(value: string) {
  const normalized = value.trim().replace(',', '.')
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return 0
  const [whole, fraction = ''] = normalized.split('.')
  const amount = Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
  return amount > 0 && amount <= maxExpenseAmount ? amount : 0
}

export function hasExpenseParticipants(roster: readonly DemoPerson[], payerId: string, consumerIds: readonly string[]) {
  const ids = new Set(roster.map(({ id }) => id))
  return ids.has(payerId) && consumerIds.every((id) => ids.has(id))
}

export function ExpenseForm({ expense, reviewedExpense, roster, viewer, walkthrough, onAddPerson, onSave, real, readOnly, saveBlocked, onRefreshRoster, reviewingAddition,
  saving, refreshingRoster, profileLimitReached, verifiedRoster = false }: {
  expense?: ExpenseDraft
  reviewedExpense?: ExpenseDraft
  roster: DemoPerson[]
  viewer: string
  walkthrough?: boolean
  verifiedRoster?: boolean
  real?: boolean
  readOnly?: boolean
  reviewingAddition?: boolean
  profileLimitReached?: boolean
  saveBlocked?: boolean
  saving?: boolean
  refreshingRoster?: boolean
  onRefreshRoster?: () => void
  onAddPerson?: AddPerson
  onSave: (draft: ExpenseValues) => void
}) {
  const money = useRoomMoney()
  const currency = roomCurrencies[useRoomCurrency()]
  const language = useLanguage()
  const copy = useCopy()
  const [payer, setPayer] = useState<string | undefined>(expense?.payerId ?? viewer)
  const [amountText, setAmountText] = useState(expense ? formatAmount(expense.amount).replace(/\s/g, '') : '')
  const [selected, setSelected] = useState(expense ? [...expense.consumerIds] : roster.filter(({ departed }) => !departed).map(({ id }) => id))
  const [removedConsumers, setRemovedConsumers] = useState<DemoPerson[]>([])
  const [removedPayer, setRemovedPayer] = useState<DemoPerson>()
  const previousRoster = useRef<DemoPerson[]>(undefined)
  const [errors, setErrors] = useState<{ description?: string; amount?: string }>({})
  const [picker, setPicker] = useState<'payer' | 'consumers' | null>(null)
  const amountInput = useRef<HTMLInputElement>(null)
  const payerPickerTrigger = useRef<HTMLButtonElement>(null)
  const consumerPickerTrigger = useRef<HTMLButtonElement>(null)
  const saveButton = useRef<HTMLButtonElement>(null)
  const descriptionLabel = useId()
  const amountLabel = useId()
  const payerProfile = roster.filter(({ id }) => id === payer)
  const consumers = roster.filter(({ id }) => selected.includes(id))
  const consumerOptions = roster.filter(person => isPickerOption(person, selected)).length
  // Only the revision acknowledged for this edit can preserve a departed person's role.
  const departedPayer = payerProfile.find(person => person.departed && reviewedExpense?.payerId !== person.id)
  const departedConsumers = useMemo(() => roster.filter(person => person.departed &&
    selected.includes(person.id) && !reviewedExpense?.consumerIds.includes(person.id)), [roster, selected, reviewedExpense])
  const needsRosterRefresh = real && Boolean((payer && !hasExpenseParticipants(roster, payer, selected)) ||
    departedPayer || departedConsumers.length)
  const rosterBlocked = !payer || selected.length === 0 || needsRosterRefresh || removedConsumers.length > 0
  const names = removedConsumers.map(({ name }) => '\u2068' + name + '\u2069').join(', ')
  const consumersNotice = removedConsumers.some(person => selected.includes(person.id))
    ? copy(`Склад кімнати змінився. Перевір участь у розподілі: ${names}.`, `Room membership changed. Check who shares this expense: ${names}.`)
    : removedConsumers.every(person => roster.some(profile => profile.id === person.id && profile.departed))
      ? copy(`Уже не в кімнаті: ${names}. Перевір оновлений розподіл.`, `No longer in the room: ${names}. Review the split without them.`)
      : copy(`З розподілу прибрано: ${names}. Перевір оновлений розподіл.`, `Removed from the split: ${names}. Review the updated split.`)
  const payerName = '\u2068' + removedPayer?.name + '\u2069'
  const payerNotice = removedPayer && (removedPayer.departed
    ? copy(`Попередній платник ${payerName} вибув із кімнати. Обери, хто оплатив.`, `The previous payer, ${payerName}, left the room. Choose who paid.`)
    : copy(`Профіль «${payerName}» видалено. Обери, хто оплатив.`, `The profile “${payerName}” was removed. Choose who paid.`))

  useLayoutEffect(() => {
    if (!verifiedRoster) return
    const previous = previousRoster.current
    previousRoster.current = roster

    // A picker addition may be selected before its first verified roster arrives.
    const deleted = previous?.filter(person => !roster.some(profile => profile.id === person.id)) ?? []
    const removed = [...departedConsumers, ...deleted.filter(person => selected.includes(person.id))]
    if (removed.length) {
      const ids = new Set(removed.map(person => person.id))
      setRemovedConsumers(current => [...current.filter(person => !ids.has(person.id)), ...removed])
      setSelected(current => current.filter(id => !ids.has(id)))
    }
    const invalidPayer = departedPayer ?? deleted.find(person => person.id === payer)
    if (invalidPayer) {
      setRemovedPayer(invalidPayer)
      setPayer(undefined)
    }
  }, [verifiedRoster, roster, departedPayer, departedConsumers, payer, selected])

  const amount = readAmount(amountText)
  const draftAllocation = amount && payer && !needsRosterRefresh && selected.length > 0 ? {
    amount, payerId: payer, consumerIds: selected, allocationPolicy: expense?.allocationPolicy ?? newAllocationPolicy,
  } : undefined
  const allocation = draftAllocation && expenseAllocation(draftAllocation)
  const split = draftAllocation && allocation && splitShare(draftAllocation, allocation)

  function openPayerPicker() {
    if (readOnly) return
    payerPickerTrigger.current?.focus()
    setPicker('payer')
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const submission = event.nativeEvent as SubmitEvent
    if (readOnly || !submission.submitter) return
    if (submission.submitter !== saveButton.current) {
      if (form.ownerDocument.activeElement === amountInput.current) openPayerPicker()
      else amountInput.current?.focus()
      return
    }
    if (saveBlocked || rosterBlocked || !payer) return
    const data = new FormData(form)
    const description = expenseDescription(data.get('description'))
    const problems = {
      description: !description ? (real ? copy("Введи назву витрати до 160 символів без переносів рядків.", "Enter an expense name of up to 160 characters on one line.") : copy("Введи назву витрати.", "Enter an expense name.")) : undefined,
      amount: !amount
        ? copy(`Введи суму від 0,01 до 1 000 000 ${currency.symbol}, до двох знаків після коми.`, `Enter an amount from ${currency.symbol}0.01 to ${currency.symbol}1,000,000 with up to two decimal places.`) : undefined,
    }
    setErrors(problems)
    const first = problems.description ? 'description' : problems.amount ? 'amount' : null
    if (first) {
      form.querySelector<HTMLElement>(`[name="${first}"]`)?.focus()
      return
    }
    if (description) {
      onSave({ description, amount, payerId: payer, consumerIds: selected })
    }
  }

  return <>
    <form className="expense-form" noValidate onSubmit={submit}>
      {/* The keyboard's default submit advances the form. Saving requires the visible submit button. */}
      <button type="submit" hidden />
      <div className="expense-fields form-stack">
        <label className="field"><span id={descriptionLabel}>{copy("Назва витрати", "Expense name")}</span>
          <span className="decorated-input"><Icon name="basket" />
            <input name="description" enterKeyHint="next" placeholder={copy("Продукти з ринку", "Groceries from the market")} maxLength={real ? undefined : 160} defaultValue={expense?.description} readOnly={readOnly}
              aria-labelledby={descriptionLabel}
              onChange={() => errors.description && setErrors((current) => ({ ...current, description: undefined }))}
              aria-invalid={Boolean(errors.description)} aria-describedby={errors.description ? 'description-error' : undefined} />
          </span>
          {errors.description && <span className="field-error" id="description-error" role="alert">{errors.description}</span>}
        </label>
        <label className="field"><span id={amountLabel}>{copy("Сума", "Amount")}</span>
          <span className="decorated-input"><Icon name="coins" />
            <input ref={amountInput} name="amount" inputMode="decimal" enterKeyHint="next" placeholder={copy('0,00', '0.00')} value={amountText} readOnly={readOnly}
              aria-labelledby={amountLabel}
              onChange={(event) => { setAmountText(event.target.value); if (errors.amount) setErrors((current) => ({ ...current, amount: undefined })) }}
              aria-invalid={Boolean(errors.amount)} aria-describedby={errors.amount ? 'amount-error' : undefined} />
            <span className="currency-suffix" aria-hidden="true">{currency.symbol}</span>
          </span>
          {errors.amount && <span className="field-error" id="amount-error" role="alert">{errors.amount}</span>}
        </label>
      </div>
      <div className="expense-party">
        <div className="party-group">
          <h3>{copy("Хто оплатив?", "Who paid?")}</h3>
          <SelectionSummary viewer={viewer} participants={payerProfile} />
          {removedPayer && <p className="field-error" role="status">{payerNotice}</p>}
          <button ref={payerPickerTrigger} className="button soft picker-trigger" type="button" aria-haspopup="dialog" disabled={readOnly}
            onClick={openPayerPicker}>{copy("Змінити платника", "Change payer")} <Icon name="chevron" size={16} /></button>
        </div>
        <div className="party-group">
          <div className="consumer-heading"><h3>{copy("Хто ділить витрату?", "Who shares this expense?")}</h3>
            <span className="consumer-count" role="status">{copy(`Обрано: ${consumers.length} з ${consumerOptions}`, `Selected: ${consumers.length} of ${consumerOptions}`)}</span>
          </div>
          <SelectionSummary viewer={viewer} participants={consumers} onRemove={readOnly ? undefined : (id) => {
            setSelected((current) => current.filter((personId) => personId !== id))
            consumerPickerTrigger.current?.focus({ preventScroll: true })
          }} />
          <button ref={consumerPickerTrigger} className="button soft picker-trigger" type="button" aria-haspopup="dialog" disabled={readOnly}
            onClick={(event) => { event.currentTarget.focus(); setPicker('consumers') }}>{copy("Додати до витрати", "Choose people")} <Icon name="chevron" size={16} /></button>
          <div className="split-preview" role="status">{split && allocation && <>
            <p><strong>{money(amount)}</strong> · {participantCount(selected.length, language)} · {split.approximate ? '≈' : copy("по", "each")} <strong>{money(split.share)}</strong></p>
            {allocation.covered > 0 && <RoundingNote viewerPaid={payer === viewer} text={allocation.base === 0 ? copy(...noTransfers) :
              copy(`Залишок у ${allocation.covered} ${currency.fraction} ${payer === viewer ? 'покриваю Я' : 'покриває платник'}.`,
                `The remaining ${allocation.covered} ${currency.fractionEn} ${payer === viewer ? 'is covered by me' : 'is covered by the payer'}.`)} />}
          </>}</div>
          {selected.length === 0 && <p className="field-error" id="consumers-error" role="alert">{copy("Вибери хоча б одну людину.", "Select at least one person.")}</p>}
        </div>
      </div>
      <div className={expense ? 'expense-submit expense-submit-edit' : 'expense-submit'}>
        {needsRosterRefresh && <>
          <p className="field-error" role="status">{copy("Список людей неповний. Онови його й перевір вибір.", "The participant list is incomplete. Refresh it and check your selection.")}</p>
          {onRefreshRoster && <button className="button soft" type="button" disabled={readOnly} aria-busy={refreshingRoster || undefined}
            onClick={onRefreshRoster}>{copy("Оновити список людей", "Refresh participant list")}</button>}
        </>}
        {removedConsumers.length > 0 && <div className="form-stack">
          <p className="field-error" role="status">{consumersNotice}</p>
          <button className="button soft" type="button" disabled={readOnly || needsRosterRefresh || !payer || selected.length === 0}
            onClick={() => {
              setRemovedConsumers([])
              consumerPickerTrigger.current?.focus({ preventScroll: true })
            }}>{copy("Переглянув розподіл", "I’ve reviewed the split")}</button>
        </div>}
        <button ref={saveButton} className="button primary sheet-action" type="submit" aria-busy={saving || undefined}
          disabled={readOnly || saveBlocked || rosterBlocked}>
          {expense ? copy("Зберегти зміни", "Save changes") : copy("Зберегти витрату", "Save expense")}
        </button>
        {!real && <small className="demo-caption">{expense || walkthrough ? copy("Демо · зміни діють до оновлення сторінки", "Demo · changes last until you reload") : copy("Демо · зміни не зберігаються", "Demo · changes aren’t saved")}</small>}
      </div>
    </form>
    {picker && <ParticipantPicker roster={roster} viewer={viewer} mode={picker} selected={picker === 'payer' ? (payer ? [payer] : []) : selected}
      rosterNotice={[
        removedPayer && copy('Обери нового платника.', 'Choose a new payer.'),
        removedConsumers.length > 0 && copy('Перевір оновлений розподіл.', 'Review the updated split.'),
      ].filter(Boolean).join(' ')}
      onSelect={(ids) => {
        if (picker === 'payer') {
          setPayer(ids[0])
          setRemovedPayer(undefined)
        } else setSelected(ids)
      }}
      onAdded={(id) => {
        if (picker === 'payer') {
          setPayer(id)
          setRemovedPayer(undefined)
        } else setSelected(current => current.includes(id) ? current : [...current, id])
      }}
      onAddPerson={onAddPerson} allowAddPayer={real} profileLimitReached={profileLimitReached} readOnly={readOnly}
      reviewingAddition={reviewingAddition} onClose={() => setPicker(null)} />}
  </>
}
