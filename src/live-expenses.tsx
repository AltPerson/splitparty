import { readExpense, readExpenses } from './expenses/api/expenses'
import { clearAttempt, isMemoryOnly, markUnknownAttempt, readAttempt, rememberAttempt } from './expense-attempt'
import type { ExpenseAttempt } from './expense-attempt'
import { useEffect, useRef, useState } from 'react'
import { useApiCopy, useCopy, useLanguage } from './language'
import { useQuery } from '@tanstack/react-query'
import { readWhileOnline } from './read-while-online'
import { expenseAdditionLimit, expenseEditLimit, occupiedExpenseLimit } from '../domain/room-capacity'
import { ApiError } from './api'
import type { HistorySnapshot, RefreshOverview, RoomOverview, RoomExpense } from './api'
import { Expenses } from './expenses'
import { expenseKey, expensesKey, guestSession, queryClient, roomKey } from './guest-session'
import { LiveCalculations } from './live-calculations'
import type { RoomCalculations } from './live-calculations'
import { LiveSettlementDialog, LiveSettlementHistory } from './live-settlements'
import type { SettlementAttempt } from './live-settlements'
import { Empty, Icon, Sheet } from './ui'
import { notificationMessage } from './notification-events'
import type { NotificationEvent } from './notification-events'
import { ExpenseValues, LiveExpenseEditor, expenseLifecycle, type Finish, type RefreshWarning } from './expenses/LiveExpenseEditor'
import { presentPerson } from './expenses/use-expense-participants'
import emptyExpenses from './assets/art/empty-expenses.svg'

export function LiveExpenses({ guest, data, roomError, roomRetryShown, historyError, fetching, refreshRoom, showHistory, refreshHistory, refreshOnWake, personal }: {
  guest: string; data: RoomOverview; roomError: unknown; roomRetryShown: boolean; historyError: unknown; fetching: boolean; refreshRoom: RefreshOverview; refreshOnWake: boolean
  showHistory: (open: boolean) => void; refreshHistory: () => Promise<HistorySnapshot>; personal: RoomCalculations
}) {
  const { apiMessage } = useApiCopy()
  const copy = useCopy()
  const language = useLanguage()
  const { room } = data
  const settlementReviewKey = `splitparty:settlement-review:${guest}:${room.id}`
  const [editor, setEditor] = useState<'new' | RoomExpense>()
  const [openForDelete, setOpenForDelete] = useState(false)
  const [showExpenseLimits, setShowExpenseLimits] = useState(false)
  const [history, setHistory] = useState(false)
  const [calculation, setCalculation] = useState<{ snapshot: RoomExpense[] } | { recovery: SettlementAttempt }>()
  const [settlementAttempt, setSettlementAttempt] = useState<SettlementAttempt | undefined>(() => {
    try { return sessionStorage.getItem(settlementReviewKey) === '1' ? {} : undefined }
    catch { return undefined }
  })
  const [pendingCreate, setPendingCreate] = useState(() => readAttempt(guest, room))
  const [memoryOnly, setMemoryOnly] = useState(() => isMemoryOnly(guest, room.id))
  useEffect(() => {
    if (pendingCreate === 'unknown') markUnknownAttempt(guest, room)
  }, [guest, room, pendingCreate])
  const [savedRefreshWarning, setSavedRefreshWarning] = useState<RefreshWarning>()
  const [refreshing, setRefreshing] = useState(false)
  const refreshInFlight = useRef(false)
  const clearWarning = useRef<(() => void) | undefined>(undefined)
  const opener = useRef<HTMLElement | null>(null)
  const historyButton = useRef<HTMLButtonElement>(null)
  const calculationSaved = useRef(false)
  const roster = data.participants.map(presentPerson)
  const expenses = data.pending
  const occupied = expenses.length + data.finalizedCount
  const hasHistory = data.finalizedCount > 0
  const finalCalculated = hasHistory && expenses.length === 0
  const usage = data.expenseUsage
  const limits = usage && [
    { title: copy("Місця для витрат", "Expense slots"), icon: 'receipt', tone: 'tone-sage',
      remaining: Math.max(0, occupiedExpenseLimit - occupied), total: occupiedExpenseLimit,
      rule: copy("Нова витрата займає одне місце. Видалення звільняє його.", "Each expense fills one slot. Deleting it frees the slot.") },
    { title: copy("Додавання", "Additions"), icon: 'plus', tone: 'tone-peach',
      remaining: Math.max(0, expenseAdditionLimit - usage.additions), total: expenseAdditionLimit,
      rule: copy("Кожна нова збережена витрата використовує одне додавання. Видалення його не повертає.", "Each new expense uses one addition. Deleting it does not restore the addition.") },
    { title: copy("Редагування", "Edits"), icon: 'edit', tone: 'tone-lavender',
      remaining: Math.max(0, expenseEditLimit - usage.edits), total: expenseEditLimit,
      rule: copy("Кожне збереження змін у наявній витраті використовує одне редагування.", "Each time you save changes to an expense, you use one edit.") },
  ] as const
  const remainingRatio = limits && Math.min(1, ...limits.map(limit => limit.remaining / limit.total))
  const additionsExhausted = usage !== undefined && usage.additions >= expenseAdditionLimit
  const createLimit = hasHistory ? 'beta_finalized' : additionsExhausted ? 'beta_add_limit' :
    occupied >= occupiedExpenseLimit ? 'expense_limit_reached' : undefined
  const closed = room.closedAt !== null
  const error = roomError
  const pendingEditor = editor === 'new' ? undefined : editor
  const viewOnly = pendingEditor && pendingEditor.createdByParticipantId !== room.participantId
  const missing = pendingEditor && !expenses.some(item => item.id === pendingEditor.id)
  const sealedHistory = data.history && data.history.finalizedCount === data.finalizedCount ? data.history.finalized : undefined
  const fullList = useQuery({
    queryKey: expensesKey(guest,room.id), enabled: false,
    refetchOnWindowFocus: refreshOnWake, refetchOnReconnect: refreshOnWake,
    queryFn: ({signal}) => guestSession.scoped(guest, actor => readExpenses(actor,room.id,signal),signal),
  })
  // Absence from the pending snapshot can also mean the expense was finalized.
  const missingDetail = useQuery({
    queryKey: [...expenseKey(guest,room.id,pendingEditor?.id ?? ''), 'lifecycle', room.membershipVersion],
    enabled: Boolean(missing),
    queryFn: ({signal}) => guestSession.scoped(guest, async actor => {
      const id = pendingEditor!.id
      const result = await readExpense({ guest: actor, roomId: room.id, expenseId: id, signal }).catch(async failure => {
        if (!signal.aborted && failure instanceof ApiError &&
            ([401,403,404].includes(failure.status) || failure.code === 'identity_changed')) await refreshRoom()
        throw failure
      })
      signal.throwIfAborted()
      if (!expenseLifecycle(result.expense)) {
        // A pending detail alone cannot restore an item to the shared active snapshot.
        const current = await refreshRoom()
        signal.throwIfAborted()
        if (!current.pending.some(item => item.id === id)) throw new ApiError(409, 'expense_revision_conflict')
      }
      return result
    }, signal),
  })
  const detail = missing && missingDetail.isSuccess ? missingDetail.data.expense : undefined
  const latest = pendingEditor && (expenses.find(item => item.id === pendingEditor.id) ??
    (detail && 'consumerIds' in detail ? detail : undefined))
  const updateRequired = error instanceof ApiError &&
    ['financial_client_update_required', 'invalid_financial_protocol'].includes(error.code)

  async function refreshExpenses() {
    const { data } = await fullList.refetch({throwOnError:true})
    if (!data) throw new ApiError(200,'invalid_response')
    return data.expenses
  }


  async function refresh() {
    if (refreshInFlight.current) return
    refreshInFlight.current = true
    const warningAtStart = clearWarning.current
    setRefreshing(true)
    try {
      try {
        if (savedRefreshWarning === 'roundReadFailed') await readWhileOnline(refreshHistory)
        else await readWhileOnline(() => refreshRoom())
        if (clearWarning.current !== warningAtStart) return
        setSavedRefreshWarning(undefined)
        clearWarning.current?.()
        clearWarning.current = undefined
      } catch { /* Keep the warning until a read succeeds. */ }
    } finally {
      refreshInFlight.current = false
      setRefreshing(false)
    }
  }

  function markSettlementAttempt(attempt?: SettlementAttempt) {
    setSettlementAttempt(attempt)
    try {
      if (attempt) sessionStorage.setItem(settlementReviewKey, '1')
      else sessionStorage.removeItem(settlementReviewKey)
    } catch { /* Keep the marker in memory when tab storage is unavailable. */ }
  }

  function openCalculation(value: NonNullable<typeof calculation>) {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setCalculation(value)
  }

  function closeCalculation() {
    setCalculation(undefined)
    const target = calculationSaved.current ? historyButton.current : opener.current
    calculationSaved.current = false
    requestAnimationFrame(() => (target?.isConnected && !target.matches(':disabled') ? target : historyButton.current)?.focus({ preventScroll: true }))
  }

  function finishSave(finish: Finish, outcome: NotificationEvent, warning: RefreshWarning, failedRead: boolean) {
    if (failedRead) {
      clearWarning.current?.()
      clearWarning.current = finish(warning)
      setSavedRefreshWarning(warning)
    } else finish(outcome)
  }

  async function savedSettlement(snapshot: readonly RoomExpense[], finish: Finish) {
    calculationSaved.current = true
    const key = roomKey(guest, room.id)
    await queryClient.cancelQueries({queryKey:key,exact:true})
    const sealed = new Set(snapshot.map(item => item.id))
    queryClient.setQueryData<RoomOverview>(key,current => {
      if (!current) return current
      const pending = current.pending.filter(item => !sealed.has(item.id))
      return {...current,syncRevision:undefined,personal:undefined,pending,finalizedCount:current.finalizedCount + current.pending.length - pending.length}
    })
    const failed = await readWhileOnline(() => refreshRoom()).then(() => false, () => true)
    return () => finishSave(finish, 'roundSaved', 'roundReadFailed', failed)
  }

  function saveAttempt(attempt?: ExpenseAttempt | 'unknown') {
    if (typeof attempt === 'object') setMemoryOnly(!rememberAttempt(guest, room.id, attempt))
    else if (attempt === 'unknown') markUnknownAttempt(guest, room)
    else clearAttempt(guest, room.id)
    setPendingCreate(attempt)
  }

  function limitsButton() {
    if (closed || hasHistory || remainingRatio === undefined) return null
    const percent = Math.round(100 * remainingRatio)
    const low = remainingRatio <= 0.2
    const exhausted = remainingRatio === 0
    const tone = exhausted ? ' tone-exhausted' : low ? ' tone-peach' : ''
    const label = exhausted ? copy('Ліміт вичерпано', 'A limit exhausted') :
      low ? copy('Ліміти закінчуються', 'Limits running low') : copy('Ліміти кімнати', 'Room limits')
    return <button type="button" className={'button room-limits' + tone}
      aria-haspopup="dialog" onClick={() => setShowExpenseLimits(true)}>
      <span className="room-limits-label"><Icon name={low ? 'warning' : 'info'} size={16} />{label}</span>
      <span className="sr-only"> · </span>
      <strong className="room-limits-percent">{percent}%</strong>
      <span className="sr-only">{copy('Найменший залишок серед лімітів кімнати. Переглянути деталі.',
        'Lowest remaining room quota. View details.')}</span>
    </button>
  }

  function open(value: 'new' | RoomExpense, forDelete = false) {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setOpenForDelete(forDelete)
    setEditor(value)
  }

  function dismiss() {
    setEditor(undefined)
    const target = opener.current
    requestAnimationFrame(() => (target?.isConnected ? target : historyButton.current)?.focus({ preventScroll: true }))
  }

  return <>
    {error && !savedRefreshWarning ? <section className="expense-section"><div className="surface empty">
        <h2>{copy("Не вдалося завантажити витрати", "Could not load expenses")}</h2>
        {!refreshing && <p className="field-error" role="alert">{apiMessage(error)}</p>}
        {updateRequired ? <button className="button soft" type="button" onClick={() => window.location.reload()}>{copy("Перезавантажити сторінку", "Reload page")}</button> : !roomRetryShown &&
          <button className="button soft" type="button" aria-busy={refreshing || undefined} disabled={refreshing || fetching}
            onClick={() => void refresh()}>{copy("Спробувати ще раз", "Try again")}</button>}
      </div></section> :
        <Expenses closed={closed || finalCalculated} expenses={closed ? [] : expenses} roster={roster} viewer={room.participantId}
          emptyState={<Empty image={emptyExpenses} title={finalCalculated ? copy('Фінальний підрахунок збережено', 'Final settlement saved') :
            closed ? copy('Витрати в архіві', 'Expenses archived') : occupied ? copy('Немає витрат до підрахунку', 'No expenses to settle') : copy('Поки немає витрат', 'No expenses yet')}>
            <p className="muted">{closed || finalCalculated ? copy('Переглянь історію витрат і свої розрахунки.', 'View your expense history and balances.') :
              occupied ? copy('Попередні витрати можна переглянути нижче.', 'View earlier expenses below.') : copy('Додай першу спільну витрату.', 'Add your first shared expense.')}</p>
          </Empty>}
          calculateBlocked={Boolean(settlementAttempt)}
          calculateLabel={room.isOrganizer ? copy('Порахувати всі', 'Settle all') : copy('Переглянути підрахунок', 'Review settlement')}
          headingAction={limitsButton()}
          canEdit={(expense) => expense.createdByParticipantId === room.participantId}
          onDelete={(expense) => open(expense, true)}
          onCalculate={(selected) => openCalculation({ snapshot: selected })}
          addDisabled={Boolean(createLimit)} onAdd={() => open('new')} onOpen={(id) => {
            const expense = expenses.find((item) => item.id === id)
            if (expense && expense.deletedAt === null) open(expense)
          }} />}
    <div className="room-destinations live-expense-destinations">
      {savedRefreshWarning && <div className="form-stack">
        {!refreshing && <p className="muted">{notificationMessage(savedRefreshWarning, language)}</p>}
        <button className="button soft" type="button" aria-busy={refreshing || undefined} disabled={refreshing || fetching}
          onClick={() => void refresh()}>{copy("Оновити дані кімнати", "Refresh room")}</button>
      </div>}
      {!closed && !hasHistory && createLimit && <p role="status">{apiMessage(new ApiError(409, createLimit))}</p>}
      {pendingCreate && <button className="button soft" type="button" aria-haspopup="dialog"
        onClick={() => open('new')}>{copy('Перевірити збереження витрати', 'Check expense save')}</button>}
      {settlementAttempt && <button className="button soft" type="button" aria-haspopup="dialog"
        onClick={() => openCalculation({ recovery: settlementAttempt })}>{copy("Перевірити стан підрахунку", "Check settlement status")}</button>}
      {(closed || hasHistory) && <>
        <button ref={historyButton} className="button navigation-action room-destination history-entry" type="button" aria-haspopup="dialog"
          onClick={() => { setHistory(true); showHistory(true) }}>
          <span className="item-icon tone-sage"><Icon name="receipt" /></span>
          <span>{closed ? copy('Історія витрат', 'Expense history') : copy('Вже пораховані', 'Settled expenses')}{!closed && !data.expenseLoadError && ` · ${data.finalizedCount}`}</span>
        </button>
        <LiveCalculations key={guest + ':' + room.id} guest={guest} room={room} live={personal} />
      </>}
    </div>
    {showExpenseLimits && limits && <Sheet title={copy("Доступні ліміти", "Available limits")} variant="compact" blurBackdrop onClose={() => setShowExpenseLimits(false)}>
      {() => <dl className="expense-limit-rules">
        {limits.map(limit => <div key={limit.icon}>
          <dt><span className={`expense-limit-chip ${limit.tone}`}><Icon name={limit.icon} size={15} /></span>
            <span>{limit.title}</span>
            <span className={`expense-rule-count ${limit.tone}`}>{copy(`Вільно ${limit.remaining} із ${limit.total}`, `${limit.remaining} of ${limit.total} available`)}</span></dt>
          <dd>{limit.rule}</dd>
        </div>)}
      </dl>}
    </Sheet>}
    {history && <Sheet variant="room-detail" scrollLabel={copy("Список витрат", "Expense list")} title={closed ? copy("Історія витрат", "Expense history") : copy("Вже пораховані", "Settled expenses")} onClose={() => { setHistory(false); showHistory(false) }}>
      {() => <LiveSettlementHistory room={room}
        roster={roster}
        expenses={[...expenses, ...(data.history?.finalized ?? [])]} rounds={data.history?.rounds ?? []}
        loading={fetching || refreshing} unavailable={Boolean(historyError || error || !data.history || data.history.finalizedCount !== data.finalizedCount)}
        retry={() => void refresh()} />}
    </Sheet>}
    {calculation && <LiveSettlementDialog {...calculation} guest={guest} room={room} roster={roster} expenses={[...expenses, ...(sealedHistory ?? [])]}
      hasHistory={hasHistory} roomUnavailable={Boolean(error)}
      onClose={closeCalculation} onAttempt={markSettlementAttempt} onSaved={savedSettlement}
      refreshRoom={refreshRoom} refreshHistory={refreshHistory} />}
    {viewOnly ? <Sheet title={copy("Деталі витрати", "Expense details")} onClose={dismiss}>
      {() => detail?.deletedAt != null ? <p role="status">{apiMessage(new ApiError(409, 'expense_deleted'))}</p> :
        <ExpenseValues expense={latest ?? pendingEditor} roster={roster} viewer={room.participantId} />}
    </Sheet> : editor && <LiveExpenseEditor guest={guest} data={data} roster={roster} initial={pendingEditor} latest={latest} openForDelete={openForDelete}
      createLimit={createLimit} overviewError={roomError}
      removedFromList={detail?.deletedAt != null} pendingMissing={Boolean(missing)} lookupFailed={missingDetail.isError && !missingDetail.isFetching}
      retryLookup={() => { void missingDetail.refetch({ cancelRefetch: false }) }}
      closeEditor={dismiss} refreshRoom={refreshRoom} refreshExpenses={refreshExpenses}
      pendingCreate={editor === 'new' ? pendingCreate : undefined} memoryOnly={memoryOnly}
      saveAttempt={saveAttempt} finishSave={finishSave} />}
  </>
}
