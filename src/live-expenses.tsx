import { clearAttempt, isMemoryOnly, markUnknownAttempt, needsLegacyReview, readAttempt, rememberAttempt } from './expense-attempt'
import type { ExpenseAttempt, PendingCreate } from './expense-attempt'
import { Fragment, useEffect, useRef, useState } from 'react'
import { useApiCopy, useCopy, useLanguage } from './language'
import { onlineManager, useQuery } from '@tanstack/react-query'
import { newParticipantName } from '../domain/room-names'
import { expenseAdditionLimit, expenseEditLimit, occupiedExpenseLimit, retainedRoomProfileLimit } from '../domain/room-capacity'
import { api, ApiError, isAmbiguousWrite, sameRoomViewer } from './api'
import type { ExpenseTombstone, HistorySnapshot, RefreshOverview, RoomDetails, RoomOverview, RoomExpense } from './api'
import { art, participantCount, participantLabel } from './demo'
import { useRoomMoney } from './room-currency'
import type { DemoPerson, ExpenseValues as DraftValues } from './demo'
import { ExpenseBreakdown, ExpenseForm, Expenses, hasExpenseParticipants } from './expenses'
import { expenseKey, expensesKey, guestSession, queryClient, roomKey } from './guest-session'
import { LiveCalculations } from './live-calculations'
import type { RoomCalculations } from './live-calculations'
import { LiveSettlementDialog, LiveSettlementHistory } from './live-settlements'
import type { SettlementAttempt } from './live-settlements'
import { uncertainParticipantAddition } from './room-management'
import { Empty, Icon, Sheet } from './ui'
import { useNotifications } from './notifications'
import { notificationMessage } from './notification-events'
import type { NotificationEvent } from './notification-events'
import { useMounted } from './use-mounted'

type RefreshRoom = RefreshOverview
type Review = { notice: string; expense?: RoomExpense | ExpenseTombstone }
type Finish = (event: NotificationEvent) => (() => void) | undefined
type RefreshWarning = 'expenseSaveReadFailed' | 'expenseDeleteReadFailed' | 'roundReadFailed'

// A shared query can pause before its HTTP timeout starts. Stop waiting in the
// editor on disconnect, without cancelling room synchronization for other views.
async function readWhileOnline<T>(read: (signal: AbortSignal) => Promise<T>) {
  // Only Query's pause state blocks the read. The browser can report offline on a working connection.
  if (!onlineManager.isOnline()) throw new ApiError(0, 'network_failure')
  const controller = new AbortController()
  const unsubscribe = onlineManager.subscribe(online => {
    if (!online) controller.abort(new ApiError(0, 'network_failure'))
  })
  try {
    const offline = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true })
    })
    return await Promise.race([read(controller.signal), offline])
  } finally { unsubscribe() }
}

function presentExpense(expense: RoomExpense) {
  return { ...expense, round: expense.settlementRoundId ?? undefined }
}

function presentPerson({ id, displayName, claimed, membershipState }: RoomDetails['participants'][number]): DemoPerson {
  const departed = membershipState === 'left' || membershipState === 'kicked'
  return { id, name: displayName, claimed, departed, role: departed ? 'Вже не в кімнаті' : claimed ? 'У кімнаті' : 'Вільний профіль' }
}

function lifecycle(expense: RoomExpense | ExpenseTombstone | undefined) {
  if (expense?.deletedAt != null) return 'expense_deleted'
  if (expense && 'settlementRoundId' in expense && expense.settlementRoundId != null) return 'expense_finalized'
}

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
  const visible = expenses.map(presentExpense)
  const closed = room.closedAt !== null
  const error = roomError
  const pendingEditor = editor === 'new' ? undefined : editor
  const viewOnly = pendingEditor && pendingEditor.createdByParticipantId !== room.participantId
  const missing = pendingEditor && !expenses.some(item => item.id === pendingEditor.id)
  const sealedHistory = data.history && data.history.finalizedCount === data.finalizedCount ? data.history.finalized : undefined
  const fullList = useQuery({
    queryKey: expensesKey(guest,room.id), enabled: false,
    refetchOnWindowFocus: refreshOnWake, refetchOnReconnect: refreshOnWake,
    queryFn: ({signal}) => guestSession.scoped(guest, actor => api.expenses(actor,room.id,signal),signal),
  })
  // Absence from the pending snapshot can also mean the expense was finalized.
  const missingDetail = useQuery({
    queryKey: [...expenseKey(guest,room.id,pendingEditor?.id ?? ''), 'lifecycle', room.membershipVersion],
    enabled: Boolean(missing),
    queryFn: ({signal}) => guestSession.scoped(guest, async actor => {
      const id = pendingEditor!.id
      const result = await api.expense(actor, room.id, id, signal).catch(async failure => {
        if (!signal.aborted && failure instanceof ApiError &&
            ([401,403,404].includes(failure.status) || failure.code === 'identity_changed')) await refreshRoom()
        throw failure
      })
      signal.throwIfAborted()
      if (!lifecycle(result.expense)) {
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
        if (savedRefreshWarning === 'roundReadFailed') await refreshHistory()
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
    const failed = await refreshRoom().then(() => false, () => true)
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
        <Expenses empty={occupied === 0} closed={closed || finalCalculated} expenses={closed ? [] : visible} roster={roster} viewer={room.participantId}
          emptyState={<Empty image={art.emptyExpenses} title={finalCalculated ? copy('Фінальний підрахунок збережено', 'Final settlement saved') :
            closed ? copy('Витрати в архіві', 'Expenses archived') : occupied ? copy('Немає витрат до підрахунку', 'No expenses to settle') : copy('Поки немає витрат', 'No expenses yet')}>
            <p className="muted">{closed || finalCalculated ? copy('Переглянь історію витрат і свої розрахунки.', 'View your expense history and balances.') :
              occupied ? copy('Попередні витрати можна переглянути нижче.', 'View earlier expenses below.') : copy('Додай першу спільну витрату.', 'Add your first shared expense.')}</p>
          </Empty>}
          allForCalculation calculateBlocked={Boolean(settlementAttempt)}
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

function ExpenseValues({ expense, roster, viewer }: { expense: RoomExpense; roster: DemoPerson[]; viewer: string }) {
  const money = useRoomMoney()
  const copy = useCopy()
  const language = useLanguage()
  const consumers = expense.consumerIds.map((id, index) => <span key={id}>{index > 0 && ', '}
    <bdi>{participantLabel(id, viewer, roster.find((person) => person.id === id), language)}</bdi></span>)
  return <div className="form-stack">
    <div className="expense-record-heading"><strong>{expense.description}</strong><strong className="money">{money(expense.amount)}</strong></div>
    <p className="muted">{copy("Хто ділить витрату:", "People sharing the expense:")} {consumers}</p>
    <ExpenseBreakdown expense={expense} roster={roster} viewer={viewer} />
  </div>
}

function LiveExpenseEditor({ guest, data, roster, initial, latest, openForDelete, createLimit, overviewError, removedFromList, pendingMissing, lookupFailed, retryLookup, closeEditor, refreshRoom, refreshExpenses,
  pendingCreate, memoryOnly, saveAttempt, finishSave }: {
  guest: string; data: RoomOverview; roster: DemoPerson[]; initial?: RoomExpense; latest?: RoomExpense
  openForDelete: boolean
  createLimit?: string; overviewError: unknown
  removedFromList: boolean; pendingMissing: boolean; lookupFailed: boolean; retryLookup: () => void
  closeEditor: () => void; refreshRoom: RefreshRoom; refreshExpenses: () => Promise<RoomExpense[]>
  pendingCreate: PendingCreate; memoryOnly: boolean; saveAttempt: (attempt?: ExpenseAttempt | 'unknown') => void
  finishSave: (finish: Finish, outcome: NotificationEvent, warning: RefreshWarning, failedRead: boolean) => void
}) {
  const money = useRoomMoney()
  const language = useLanguage()
  const copy = useCopy()
  const confirmedProfileReadFailed = copy('Людину додано, але список не оновився. Натисни «Додати» ще раз, щоб перевірити список.',
    'Person added, but the list did not refresh. Select Add again to check the list.')
  const { apiMessage } = useApiCopy()
  const { begin } = useNotifications()
  const { room } = data
  const mounted = useMounted()
  const lock = useRef(false)
  const openedRoom = useRef(room).current
  const intentAtReview = useRef(room)
  const [pendingAction, setPendingAction] = useState<'save' | 'delete' | 'roster' | 'review'>()
  const busy = Boolean(pendingAction)
  const closingAfterWrite = useRef(false)
  const [confirmDelete, setConfirmDelete] = useState<'card' | 'editor' | undefined>(openForDelete ? 'card' : undefined)
  const [impact, setImpact] = useState<{
    data: NonNullable<ApiError['impact']>; draft?: DraftValues; finish: (notify: () => void) => void
  }>()
  const [reviewedExpense, setReviewedExpense] = useState(initial)
  const [unconfirmed, setUnconfirmed] = useState<'save' | 'delete'>()
  const [editLimitRefused, setEditLimitRefused] = useState(false)
  const [error, setError] = useState('')
  const [stopped, setStopped] = useState('')
  const [profileReview, setProfileReview] = useState<{ name: string; confirmedId?: string }>()
  const attempt = typeof pendingCreate === 'object' ? pendingCreate : undefined
  const [retrying, setRetrying] = useState(false)
  const [upgradeRequired, setUpgradeRequired] = useState(false)
  const [review, setReview] = useState<Review | undefined>()
  const reviewExpense = review?.expense && 'consumerIds' in review.expense ? review.expense : undefined
  const reviewRosterIncomplete = Boolean(reviewExpense && !hasExpenseParticipants(roster, reviewExpense.payerId, reviewExpense.consumerIds))
  const lifecycleCode = lifecycle(latest) ?? lifecycle(review?.expense) ?? (removedFromList ? 'expense_deleted' : undefined)
  const sameViewer = sameRoomViewer(openedRoom, room)
  const unavailable = stopped || (!sameViewer ? apiMessage(new ApiError(409, 'membership_changed')) : room.closedAt !== null ? apiMessage(new ApiError(409, 'room_closed')) :
    lifecycleCode ? apiMessage(new ApiError(409, lifecycleCode)) : '')
  const createBlocked = !initial && Boolean(createLimit || overviewError)

  const lookupFeedback = pendingMissing && !unavailable && (lookupFailed
    ? <div className="form-stack"><p className="field-error" role="alert">{copy("Не вдалося перевірити стан витрати.", "Could not check expense status.")}</p>
      <button className="button soft" type="button" onClick={retryLookup}>{copy("Перевірити стан витрати", "Check expense status")}</button></div>
    : <p role="status">{copy("Перевіряємо стан витрати…", "Checking expense status…")}</p>)

  async function run(action: NonNullable<typeof pendingAction>, task: () => Promise<void>) {
    if (lock.current) return
    lock.current = true
    setPendingAction(action)
    try { await task() }
    finally {
      if (!closingAfterWrite.current) {
        lock.current = false
        setPendingAction(undefined)
      }
    }
  }

  function refreshEditor(provided?: Parameters<RefreshRoom>[0]) {
    return readWhileOnline(() => refreshRoom(provided))
  }

  function retryRoster() {
    void run('roster', async () => {
      setError('')
      try {
        const current = (await refreshEditor()).room
        if (!mounted.current) return
        if (!sameRoomViewer(openedRoom, current)) throw new ApiError(409, 'membership_changed')
        intentAtReview.current = current
      }
      catch (failure) { setError(copy("Не вдалося оновити список людей. ", "Could not refresh the participant list. ") + apiMessage(failure)) }
    })
  }

  async function checkReview(notice: string) {
    setReview({ notice })
    setError('')
    try {
      if (!initial) return
      const { expense } = await readWhileOnline(disconnect => queryClient.fetchQuery({
        queryKey: [...expenseKey(guest, room.id, initial.id), 'review', room.membershipVersion],
        retry: false,
        queryFn: ({ signal }) => {
          // Room invalidation and loss of connectivity both invalidate this review.
          const current = AbortSignal.any([signal, disconnect])
          return guestSession.scoped(guest, actor => api.expense(actor, room.id, initial.id, current), current)
        },
      }))
      if (!mounted.current) return
      setReview({ notice, expense })
      const [updated] = await Promise.allSettled([refreshEditor()])
      if (mounted.current && updated.status === 'fulfilled' && sameRoomViewer(openedRoom, updated.value.room)) intentAtReview.current = updated.value.room
    } catch (failure) {
      if (!mounted.current) return
      const message = apiMessage(failure)
      if (failure instanceof ApiError && ['room_not_found', 'expense_not_found'].includes(failure.code)) setStopped(message)
      else setError(copy("Не вдалося перевірити актуальні витрати. ", "Could not check the current expenses. ") + message)
    }
  }

  function mutate(draft: DraftValues | undefined, closeAfter: (notify: () => void) => void, confirmation?: NonNullable<ApiError['impact']>) {
    const retry = Boolean(attempt)
    if (pendingMissing || (unavailable && !retry) || (!retry && (review || createBlocked || pendingCreate)) ||
      (draft && editsExhausted) || (!draft && !reviewedExpense)) return
    void run(draft ? 'save' : 'delete', async () => {
      const finish = begin(guest)
      setError('')
      setUnconfirmed(undefined)
      setRetrying(retry)
      let operation = attempt
      if (!initial && draft && !operation) {
        const { participantId, membershipVersion } = openedRoom
        const { rosterVersion } = room
        if (membershipVersion === undefined || rosterVersion === undefined) {
          setError(apiMessage(new ApiError(409, 'membership_changed')))
          return
        }
        operation = { participantId, membershipVersion, rosterVersion, operationId: crypto.randomUUID(), input: draft }
        saveAttempt(operation)
      }
      const before = queryClient.getQueryState<RoomOverview>(roomKey(guest, room.id))
      let snapshot: RoomOverview | null | undefined
      try {
        const receipt = await guestSession.scoped(guest, async (actor) => {
          // The form owns its selections. Only the acknowledged roster version changes.
          const intent = confirmation ? { ...openedRoom, rosterVersion: confirmation.rosterVersion }
            : draft ? { ...openedRoom, rosterVersion: room.rosterVersion } : intentAtReview.current
          if (reviewedExpense) {
            const { id, revision } = reviewedExpense
            return draft ? api.editExpense(actor, room.id, id, draft, revision, intent, confirmation?.digest, true)
              : api.deleteExpense(actor, room.id, id, revision, intent, confirmation?.digest, true)
          }
          if (operation) return api.createExpense(actor, room.id, operation.input, operation, true)
          throw new Error('Expense draft is missing')
        })
        snapshot = receipt.overview
      } catch (failure) {
        // An earlier editor must never clear a newer purchase after navigation.
        if (!mounted.current) return
        if (!initial) {
          // A failed retry cannot rule out a delayed first commit. Only definitive
          // rejection of the first write or invalidation can discard its key.
          const code = failure instanceof ApiError ? failure.code : ''
          const invalid = ['room_not_found', 'session_required', 'identity_changed', 'expense_deleted',
            'expense_operation_conflict', 'membership_changed', 'room_closed', 'beta_finalized'].includes(code)
          if (invalid || (!retry && failure instanceof ApiError && !isAmbiguousWrite(failure) &&
            ['invalid_body', 'invalid_participants', 'expense_limit_reached', 'beta_add_limit'].includes(code))) {
            // A changed roster prevents retry, but cannot disprove a prior commit.
            saveAttempt(retry && code === 'membership_changed' ? 'unknown' : undefined)
          } else {
            const incompatible = code === 'invalid_financial_protocol' || code === 'financial_client_update_required'
            setUpgradeRequired(incompatible)
            setError(incompatible
              ? copy('Версії різняться. Повтори спробу після оновлення сервера.', 'Versions differ. Retry after the server is updated.')
              : apiMessage(failure))
            return
          }
        }
        if (failure instanceof ApiError && failure.impact) {
          setImpact({ data: failure.impact, draft, finish: impact?.finish ?? closeAfter })
          return
        }
        if (initial && failure instanceof ApiError && failure.status === 409 && failure.code === 'expense_deleted') {
          closingAfterWrite.current = true
          closeAfter(() => finish(draft ? 'expenseEditDeleted' : 'expenseAlreadyDeleted'))
          void refreshRoom().catch(() => { /* The room shows its own read error and retry. */ })
          return
        }
        setImpact(undefined)
        if (initial && failure instanceof ApiError && failure.status === 0 && failure.code === 'network_failure') {
          // Keep reviewedExpense even if sync observes the first write before retry.
          setUnconfirmed(draft ? 'save' : 'delete')
          return
        }
        if (isAmbiguousWrite(failure)) {
          await checkReview(copy("Не вдалося підтвердити результат. Переглянь актуальні дані перед повторною спробою.", "Could not confirm the result. Review the current details before trying again."))
        } else if (failure instanceof ApiError && failure.code === 'stale_expense_revision' && initial) {
          await checkReview(copy("Витрату вже оновлено. Переглянь актуальні дані перед повторною спробою.", "This expense has been updated. Review the current details before trying again."))
        } else if (failure instanceof ApiError && failure.code === 'membership_changed' && initial) {
          await checkReview(apiMessage(failure))
        } else {
          const message = apiMessage(failure)
          if (retry && failure instanceof ApiError && failure.code === 'membership_changed') {
            setError(copy('Склад кімнати змінився. Попередня покупка могла зберегтися. Перевір список витрат.',
              'Room membership changed. The purchase may already be saved. Check the expense list.'))
            await Promise.allSettled([refreshEditor()])
          } else if (failure instanceof ApiError && ['expense_operation_conflict', 'room_closed', 'expense_finalized', 'expense_deleted', 'expense_not_found', 'room_not_found'].includes(failure.code)) {
            setStopped(message)
            await Promise.allSettled([refreshEditor(), readWhileOnline(refreshExpenses)])
          } else if (failure instanceof ApiError && ['expense_limit_reached', 'beta_add_limit', 'beta_edit_limit', 'beta_finalized'].includes(failure.code)) {
            if (failure.code === 'beta_edit_limit') setEditLimitRefused(true)
            else if (initial) setError(message)
            // The refreshed overview also tells us when a slot becomes available again.
            await Promise.allSettled([refreshEditor()])
          } else {
            setError(message)
            if (failure instanceof ApiError && failure.code === 'membership_changed') await Promise.allSettled([refreshEditor(), readWhileOnline(refreshExpenses)])
          }
        }
        setConfirmDelete(undefined)
        return
      }
      if (!mounted.current) return
      closingAfterWrite.current = true
      if (!initial) saveAttempt(retry && needsLegacyReview(guest, room.id) ? 'unknown' : undefined)
      let failedRead = snapshot === null
      if (!failedRead) {
        const provided = snapshot && before?.data ? { snapshot, previous: before.data, readCount: before.dataUpdateCount } : undefined
        try { await refreshEditor(provided) }
        catch { failedRead = true }
      }
      if (!mounted.current) return
      closeAfter(() => finishSave(finish, draft ? 'expenseSaved' : 'expenseDeleted',
        draft ? 'expenseSaveReadFailed' : 'expenseDeleteReadFailed', failedRead))
    })
  }

  async function addPerson(name: string) {
    if (data.finalizedCount > 0) throw new Error(apiMessage(new ApiError(409, 'profile_creation_finalized')))
    const profile = newParticipantName(name)
    if (!profile || pendingMissing || unavailable) throw new Error(unavailable || copy("Перевір ім’я.", "Check the name."))
    const verifyScope = (details: RoomDetails) => {
      if (!mounted.current || !sameRoomViewer(openedRoom, details.room) || details.room.closedAt !== null) {
        throw new Error(apiMessage(new ApiError(409, 'membership_changed')))
      }
    }
    function confirmedProfile(details: RoomDetails, id: string) {
      verifyScope(details)
      intentAtReview.current = details.room
      const person = details.participants.find((participant) => participant.id === id)
      if (!person) throw new Error(copy("Список людей змінився. Цього профілю вже немає в кімнаті.", "The participant list has changed. This profile is no longer in the room."))
      const participant = presentPerson(person)
      if (participant.departed) throw new Error(copy("Список людей змінився. Цей профіль більше не бере участі в кімнаті.", "The participant list has changed. This profile is no longer taking part in the room."))
      return participant
    }
    if (profileReview) {
      let details: RoomDetails
      try { details = await refreshRoom() }
      catch (failure) {
        throw new Error(profileReview.confirmedId ? confirmedProfileReadFailed : apiMessage(failure), { cause: failure })
      }
      verifyScope(details)
      setProfileReview(undefined)
      if (profileReview.confirmedId && profileReview.name === profile.normalized) {
        return confirmedProfile(details, profileReview.confirmedId)
      }
      throw new Error(profileReview.confirmedId
        ? copy("Список людей оновлено. Перевір ім’я перед наступною дією.", "The participant list has been refreshed. Check the name before continuing.")
        : uncertainParticipantAddition(details, profileReview.name, language))
    }
    let person: Awaited<ReturnType<typeof api.addParticipant>>
    try {
      person = await guestSession.scoped(guest, (actor) => api.addParticipant(actor, room.id, profile.display, room.membershipVersion))
    } catch (failure) {
      if (!mounted.current) throw failure
      if (isAmbiguousWrite(failure)) {
        let details: RoomDetails
        try { details = await refreshRoom() }
        catch {
          if (mounted.current) setProfileReview({ name: profile.normalized })
          throw new Error(copy("Не вдалося підтвердити додавання чи оновити список. Перед наступною спробою перевір людей у кімнаті.", "Could not confirm the addition or refresh the list. Check the participants before trying again."), { cause: failure })
        }
        throw new Error(uncertainParticipantAddition(details, profile.normalized, language), { cause: failure })
      }
      if (failure instanceof ApiError && ['name_taken', 'roster_full', 'profile_creation_finalized'].includes(failure.code)) await Promise.allSettled([refreshRoom()])
      throw new Error(apiMessage(failure), { cause: failure })
    }
    if (!mounted.current) throw new Error(apiMessage(new ApiError(409, 'membership_changed')))
    await queryClient.cancelQueries({ queryKey: roomKey(guest, room.id), exact: true })
    let details: RoomDetails
    try {
      if (!mounted.current) throw new ApiError(409, 'membership_changed')
      details = await refreshRoom()
    } catch (failure) {
      if (!mounted.current || failure instanceof ApiError && ['identity_changed', 'membership_changed'].includes(failure.code)) throw failure
      setProfileReview({ name: profile.normalized, confirmedId: person.id })
      throw new Error(confirmedProfileReadFailed, { cause: failure })
    }
    return confirmedProfile(details, person.id)
  }

  const editsExhausted = editLimitRefused || Boolean(initial && data.expenseUsage && data.expenseUsage.edits >= expenseEditLimit)

  function deleteConfirmation(cancel: () => void, closeAfter: (notify: () => void) => void) {
    return <div className="form-stack">
      <p>{copy("Витрату «", "The expense “")}{reviewedExpense?.description}{copy("» буде видалено зі списку. Скасувати видалення не можна.", "” will be permanently deleted from the list.")}</p>
      {!busy && !pendingMissing && !unavailable && unconfirmed === 'delete' &&
        <p className="field-error" role="alert">{copy('Видалення не підтверджено. Перевір з’єднання та підтвердь видалення ще раз.',
          'Could not confirm deletion. Check your connection and confirm deletion again.')}</p>}
      {lookupFeedback}
      {!busy && unavailable && <p role="status">{unavailable}</p>}
      <div className="confirm-actions">
        <button className="button soft" type="button" disabled={busy} onClick={cancel}>{copy("Скасувати", "Cancel")}</button>
        <button className="button danger-action" type="button" disabled={busy || pendingMissing || Boolean(unavailable)} aria-busy={pendingAction === 'delete' || undefined}
          onClick={() => mutate(undefined, closeAfter)}>{copy("Підтвердити видалення", "Confirm deletion")}</button>
      </div>
    </div>
  }
  const directDelete = confirmDelete === 'card'
  return <Sheet title={directDelete ? copy("Видалити витрату?", "Delete expense?") : initial ? copy("Редагувати витрату", "Edit expense") : copy("Додати витрату", "Add an expense")} variant={directDelete ? undefined : 'expense'}
    context={directDelete ? undefined : room.name + ' · ' + participantCount(roster.length, language)} closingDisabled={busy} onClose={closeEditor}>
    {(cancel, closeAfter) => <>
      {directDelete ? deleteConfirmation(cancel, closeAfter) : <>
      {pendingCreate && (!busy || retrying) ? <section className="surface panel form-stack" aria-label={copy("Перевірка витрати", "Review expense")}>
        {attempt ? <>
          <p role="status">{copy('Збереження не підтверджено. Повтори цю спробу, щоб не додати витрату двічі.',
            'Save not confirmed. Retry this purchase to avoid adding it twice.')}</p>
          <p><bdi>{attempt.input.description}</bdi> · <strong className="money">{money(attempt.input.amount)}</strong></p>
          {memoryOnly && <p role="alert">{copy('Не перезавантажуй сторінку. Спроба зберігається лише в пам’яті.',
            'Keep this page open. The attempt is only available in memory.')}</p>}
          <button className="button primary" type="button" disabled={busy} aria-busy={busy || undefined}
            onClick={() => mutate(attempt.input, closeAfter)}>{copy('Повторити збереження', 'Retry save')}</button>
        </> : <p role="status">{copy('Дані спроби недоступні. Перед новою покупкою перевір список витрат.',
          'Save details are unavailable. Check the expense list before starting a new purchase.')}</p>}
        {error && <p className="field-error" role="alert">{error}</p>}
        <p>{copy('Починай нову покупку лише для іншої витрати. Попередня могла зберегтися.',
          'Only start a new purchase for a separate expense. The previous one may already be saved.')}</p>
        <button className="button soft" type="button" disabled={busy || upgradeRequired || Boolean(overviewError)} onClick={() => {
          if (lock.current) return
          saveAttempt()
          setError('')
          if (createBlocked || unavailable) cancel()
        }}>{copy('Почати нову покупку', 'Start a new purchase')}</button>
      </section> : <>
      <ExpenseForm real expense={initial} reviewedExpense={reviewedExpense} roster={roster} viewer={room.participantId}
        verifiedRoster={!unavailable && !overviewError && !data.expenseLoadError && data.syncRevision !== undefined &&
          room.membershipVersion !== undefined && room.rosterVersion !== undefined}
        profileLimitReached={data.participants.length >= retainedRoomProfileLimit} readOnly={busy || pendingMissing || (!initial && data.finalizedCount > 0) || Boolean(unavailable)}
        saving={pendingAction === 'save'} refreshingRoster={pendingAction === 'roster'}
        saveBlocked={Boolean(review) || editsExhausted || createBlocked} onRefreshRoster={unavailable || reviewRosterIncomplete ? undefined : retryRoster}
        reviewingAddition={Boolean(profileReview)} onAddPerson={data.finalizedCount ? undefined : addPerson} onSave={(draft) => mutate(draft, closeAfter)} />
      <div className="form-stack live-expense-feedback">
        {initial && !unavailable && !editsExhausted && data.expenseUsage && expenseEditLimit - data.expenseUsage.edits <= 5 &&
          <p role="status">{copy("Залишок редагувань:", "Edits remaining:")} {expenseEditLimit - data.expenseUsage.edits}</p>}
        {!confirmDelete && !impact && lookupFeedback}
        {!busy && unavailable && <p role="status">{unavailable}</p>}
        {!busy && !unavailable && (createBlocked || editLimitRefused && Boolean(overviewError)) && (overviewError ? <div className="form-stack">
          <p role="alert">{apiMessage(overviewError)}</p>
          <button className="button soft" type="button" onClick={() => void run('review', async () => { await Promise.allSettled([refreshEditor()]) })}>{copy("Оновити дані кімнати", "Refresh room")}</button>
        </div> : createLimit && <p role="status">{apiMessage(new ApiError(409, createLimit))}</p>)}
        {!busy && !unavailable && !error && editsExhausted && <p role="status">{apiMessage(new ApiError(409, 'beta_edit_limit'))}</p>}
        {!busy && error && <p className="field-error" role="alert">{error}</p>}
        {!busy && !confirmDelete && !pendingMissing && !unavailable && !editsExhausted && unconfirmed === 'save' &&
          <p className="field-error" role="alert">{copy('Збереження змін не підтверджено. Перевір з’єднання та збережи зміни ще раз.',
            'Could not confirm the save. Check your connection and save changes again.')}</p>}
        {review && (pendingAction !== 'save' && pendingAction !== 'delete') && <section className="surface panel form-stack" aria-label={copy("Перевірка витрати", "Review expense")}>
          <p role="status">{review.notice}</p>
          {reviewRosterIncomplete ? <>
            <p role="status">{copy("Онови список людей, щоб побачити, хто оплатив і хто ділить витрату.", "Refresh the participant list to see who paid and who shares this expense.")}</p>
            {!unavailable && <button className="button soft" type="button" disabled={busy} aria-busy={pendingAction === 'roster' || undefined}
              onClick={retryRoster}>{copy("Оновити список людей", "Refresh participant list")}</button>}
          </> : reviewExpense && <ExpenseValues expense={reviewExpense} roster={roster} viewer={room.participantId} />}
          {!unavailable && (review.expense ?
            <button className="button soft" type="button" disabled={busy || reviewRosterIncomplete} onClick={() => {
              if (lock.current || reviewRosterIncomplete) return
              if (reviewExpense) setReviewedExpense(reviewExpense)
              setReview(undefined)
            }}>{copy("Переглянув зміни", "I’ve reviewed the changes")}</button> :
            <button className="button soft" type="button" disabled={busy} aria-busy={pendingAction === 'review' || undefined}
              onClick={() => void run('review', () => checkReview(review.notice))}>{copy("Оновити для перевірки", "Refresh to review")}</button>)}
        </section>}
        {initial && !unavailable && <button className="button danger-action expense-delete" type="button" disabled={busy || pendingMissing || Boolean(review)}
          aria-haspopup="dialog" onClick={() => setConfirmDelete('editor')}>{copy("Видалити витрату", "Delete expense")}</button>}
      </div>
      </>}
      </>}
      {confirmDelete === 'editor' && <Sheet title={copy("Видалити витрату?", "Delete expense?")} closingDisabled={busy} onClose={() => setConfirmDelete(undefined)}>
        {(cancelDelete, closeDeleteAfter) => deleteConfirmation(cancelDelete, notify => closeDeleteAfter(() => closeAfter(notify)))}
      </Sheet>}
      {impact && <Sheet title={copy("Перевір зміни для колишніх учасників", "Review changes affecting former participants")} closingDisabled={busy} onClose={() => setImpact(undefined)}>
        {(cancel, closeImpact) => <div className="form-stack">
          {lookupFeedback}
          {!busy && unavailable && <p role="status">{unavailable}</p>}
          <ul className="list">{impact.data.entries.map((entry) => <li key={entry.participantId}>
            <strong><bdi>{entry.displayName}</bdi></strong>
            <p>{copy("Частка ·", "Share ·")} {money(entry.before)} → {money(entry.after)}</p>
            {(entry.receivingBefore > 0 || entry.receivingAfter > 0) &&
              <p>{copy("До отримання ·", "To receive ·")} {money(entry.receivingBefore)} → {money(entry.receivingAfter)}</p>}
            {entry.payerAfter && entry.payerBefore !== entry.payerAfter &&
              <p>{copy("Кому переказати ·", "To send ·")} <bdi>{roster.find(({ id }) => id === entry.payerBefore)?.name}</bdi>
                {' → '}<bdi>{roster.find(({ id }) => id === entry.payerAfter)?.name}</bdi></p>}
            {(entry.beforePairs.length > 0 || entry.afterPairs.length > 0) && <div className="form-stack">
              {([[copy("Було", "Before"), entry.beforePairs], [copy("Буде", "After"), entry.afterPairs]] as const).map(([label, transfers]) => <p key={label}>
                <strong>{label}</strong>{' · '}{transfers.length ? transfers.map(({ fromParticipantId, toParticipantId, amount }, index) =>
                  <Fragment key={fromParticipantId + ':' + toParticipantId}>
                    {index > 0 && ', '}<bdi>{roster.find(({ id }) => id === fromParticipantId)?.name}</bdi>
                    {' → '}<bdi>{roster.find(({ id }) => id === toParticipantId)?.name}</bdi>{' '}{money(amount)}
                  </Fragment>)
                  : copy("Без переказів", "No transfers")}
              </p>)}
            </div>}
          </li>)}</ul>
          <div className="confirm-actions">
            <button className="button soft" type="button" onClick={cancel} disabled={busy}>{copy("Скасувати", "Cancel")}</button>
            <button className="button danger-action" type="button" disabled={busy || pendingMissing || Boolean(unavailable)} aria-busy={busy || undefined}
              onClick={() => mutate(impact.draft, (notify) => closeImpact(() => impact.finish(notify)), impact.data)}>
              {copy("Підтвердити зміни", "Confirm changes")}
            </button>
          </div>
        </div>}
      </Sheet>}
    </>}
  </Sheet>
}
