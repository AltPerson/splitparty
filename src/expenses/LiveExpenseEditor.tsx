import { deleteExpense, editExpense, readExpense } from './api/expenses'
import type { PendingCreate, SaveAttempt } from './expense-attempt'
import { Fragment, useRef, useState } from 'react'
import { useApiCopy, useCopy, useLanguage } from '../localization/language'
import { readWhileOnline } from './read-while-online'
import { expenseEditLimit, retainedRoomProfileLimit } from '../../domain/room-capacity'
import { ApiError, isAmbiguousWrite, sameRoomViewer } from '../transport/api'
import type { ExpenseFields, ExpenseTombstone, RefreshOverview, RoomOverview, RoomExpense, RoomParticipant } from '../transport/api'
import { participantLabel } from '../localization/participant-label'
import { participantCount } from '../localization/participant-count'
import { useRoomMoney } from '../localization/room-currency'
import { ExpenseBreakdown, ExpenseForm, hasExpenseParticipants } from './Expenses'
import { createExpense } from './api/create-expense'
import { expenseKey, guestSession, queryClient, roomKey } from '../identity/guest-session'
import { Icon } from '../shared/ui/Icon'
import { Sheet } from '../shared/ui/Sheet'
import { useNotifications } from '../notifications/NotificationProvider'
import type { NotificationEvent } from '../notifications/notification-events'
import { useMounted } from '../shared/hooks/use-mounted'
import { useExpenseParticipants } from './use-expense-participants'
import { usePurchaseAttempt, type PreparedPurchase, type Purchase } from './use-purchase-attempt'
import { useFinancialDialog } from './use-financial-dialog'

type Review = { notice: string; expense?: RoomExpense | ExpenseTombstone }
export type Finish = (event: NotificationEvent) => (() => void) | undefined
type CloseAfter = (notify: () => void) => void
type ExpenseChange = { kind: 'edit'; draft: ExpenseFields } | { kind: 'delete' }
type ReviewedChange = ExpenseChange & { confirmation?: NonNullable<ApiError['impact']> }
type ExpenseWrite = Purchase | ReviewedChange
export type RefreshWarning = 'expenseSaveReadFailed' | 'expenseDeleteReadFailed' | 'roundReadFailed'

export function expenseLifecycle(expense: RoomExpense | ExpenseTombstone | undefined) {
  if (expense?.deletedAt != null) return 'expense_deleted'
  if (expense && 'settlementRoundId' in expense && expense.settlementRoundId != null) return 'expense_finalized'
}

function ExpenseValues({ expense, roster, viewer }: { expense: RoomExpense; roster: RoomParticipant[]; viewer: string }) {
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

export function LiveExpenseEditor({ guest, data, roster, initial, latest, openForDelete, createLimit, overviewError, removedFromList, pendingMissing, lookupFailed, retryLookup, closeEditor, refreshRoom,
  pendingCreate, memoryOnly, upgradeRequired, saveAttempt, finishSave }: {
  guest: string; data: RoomOverview; roster: RoomParticipant[]; initial?: RoomExpense; latest?: RoomExpense
  openForDelete: boolean
  createLimit?: string; overviewError: unknown
  removedFromList: boolean; pendingMissing: boolean; lookupFailed: boolean; retryLookup: () => void
  closeEditor: () => void; refreshRoom: RefreshOverview
  pendingCreate: PendingCreate; memoryOnly: boolean; upgradeRequired: boolean; saveAttempt: SaveAttempt
  finishSave: (finish: Finish, outcome: NotificationEvent, warning: RefreshWarning, failedRead: boolean) => void
}) {
  const money = useRoomMoney()
  const language = useLanguage()
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const { begin } = useNotifications()
  const { room } = data
  const mounted = useMounted()
  const openedRoom = useRef(room).current
  const intentAtReview = useRef(room)
  const [error, setError] = useState('')
  const { pendingAction, busy, run, isLocked, holdUntilClose } =
    useFinancialDialog<ExpenseWrite['kind'] | 'roster' | 'review'>()
  const saving = pendingAction === 'create' || pendingAction === 'retry' || pendingAction === 'edit'
  const [confirmDelete, setConfirmDelete] = useState<'card' | 'editor' | undefined>(openForDelete ? 'card' : undefined)
  const [impact, setImpact] = useState<{
    data: NonNullable<ApiError['impact']>; change: ExpenseChange; finish: CloseAfter
  }>()
  const [reviewedExpense, setReviewedExpense] = useState(initial)
  const [unconfirmed, setUnconfirmed] = useState<'save' | 'delete'>()
  const [editLimitRefused, setEditLimitRefused] = useState(false)
  const [stopped, setStopped] = useState('')
  const attempt = typeof pendingCreate === 'object' ? pendingCreate : undefined
  const [review, setReview] = useState<Review | undefined>()
  const reviewExpense = review?.expense && 'consumerIds' in review.expense ? review.expense : undefined
  const reviewRosterIncomplete = Boolean(reviewExpense && !hasExpenseParticipants(roster, reviewExpense.payerId, reviewExpense.consumerIds))
  const lifecycleCode = expenseLifecycle(latest) ?? expenseLifecycle(review?.expense) ?? (removedFromList ? 'expense_deleted' : undefined)
  const sameViewer = sameRoomViewer(openedRoom, room)
  const unavailable = stopped || (!sameViewer ? apiMessage(new ApiError(409, 'membership_changed')) : room.closedAt !== null ? apiMessage(new ApiError(409, 'room_closed')) :
    lifecycleCode ? apiMessage(new ApiError(409, lifecycleCode)) : '')
  const createBlocked = !initial && Boolean(createLimit || overviewError)

  const { reviewingAddition, addPerson } = useExpenseParticipants({
    guest, data, refreshRoom, openedRoom, intentAtReview, pendingMissing, unavailable, mounted,
  })
  const purchase = usePurchaseAttempt({ guest, openedRoom, room, saveAttempt, setError })

  const lookupFeedback = pendingMissing && !unavailable && (lookupFailed
    ? <div className="form-stack"><p className="field-error" role="alert">{copy("Не вдалося перевірити стан витрати.", "Could not check expense status.")}</p>
      <button className="button soft" type="button" onClick={retryLookup}>{copy("Перевірити стан витрати", "Check expense status")}</button></div>
    : <p role="status">{copy("Перевіряємо стан витрати…", "Checking expense status…")}</p>)

  function refreshEditor(provided?: Parameters<RefreshOverview>[0]) {
    return readWhileOnline(() => refreshRoom(provided))
  }

  async function refreshAfterError() {
    // The overview owns read errors and retry. Keep the original write failure in the editor.
    try { await refreshEditor() }
    catch { /* The draft stays open. */ }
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
          return guestSession.scoped(guest, actor => readExpense({
            guest: actor, roomId: room.id, expenseId: initial.id, signal: current,
          }), current)
        },
      }))
      if (!mounted.current) return
      setReview({ notice, expense })
      const updated = await refreshEditor().catch(() => undefined)
      if (mounted.current && updated && sameRoomViewer(openedRoom, updated.room)) intentAtReview.current = updated.room
    } catch (failure) {
      if (!mounted.current) return
      const message = apiMessage(failure)
      if (failure instanceof ApiError && ['room_not_found', 'expense_not_found'].includes(failure.code)) setStopped(message)
      else setError(copy("Не вдалося перевірити актуальні витрати. ", "Could not check the current expenses. ") + message)
    }
  }

  async function changeReviewedExpense(actor: string, change: ReviewedChange) {
    if (!reviewedExpense) throw new Error('Expense draft is missing')
    const { confirmation } = change
    // The form owns its selections. Only the acknowledged roster version changes.
    const intent = change.kind === 'delete' && !confirmation ? intentAtReview.current
      : { ...openedRoom, rosterVersion: confirmation?.rosterVersion ?? room.rosterVersion }
    const options = {
      guest: actor, roomId: room.id, id: reviewedExpense.id, expectedRevision: reviewedExpense.revision,
      intent, impactDigest: confirmation?.digest, includeOverview: true,
    }
    return change.kind === 'delete' ? deleteExpense(options) : editExpense({ ...options, fields: change.draft })
  }

  function writeExpense(request: ExpenseWrite, closeAfter: CloseAfter) {
    if (pendingMissing || (request.kind === 'delete' && !reviewedExpense)) return
    if (request.kind !== 'delete' && editsExhausted) return
    if (request.kind !== 'retry' && (unavailable || review || createBlocked || pendingCreate)) return

    void run(request.kind, async () => {
      const finish = begin(guest)
      setError('')
      setUnconfirmed(undefined)
      const write = request.kind === 'create' || request.kind === 'retry' ? purchase.prepare(request) : request
      if (!write) return
      const deleting = write.kind === 'delete'
      const before = queryClient.getQueryState<RoomOverview>(roomKey(guest, room.id))
      let snapshot: RoomOverview | null | undefined
      try {
        const receipt = await guestSession.scoped(guest, actor =>
          write.kind === 'create' || write.kind === 'retry'
            ? createExpense({ guest: actor, roomId: room.id, attempt: write.attempt, includeOverview: true })
            : changeReviewedExpense(actor, write))
        snapshot = receipt.overview
      } catch (failure) {
        // An earlier editor must never clear a newer purchase after navigation.
        if (!mounted.current) return
        return handleWriteFailure({ request: write, failure, finish, closeAfter })
      }

      if (!mounted.current) return
      holdUntilClose()
      if (write.kind === 'create' || write.kind === 'retry') purchase.confirmed(write.kind)
      let failedRead = snapshot === null
      if (!failedRead) {
        const provided = snapshot && before?.data ? { snapshot, previous: before.data, readCount: before.dataUpdateCount } : undefined
        try { await refreshEditor(provided) }
        catch { failedRead = true }
      }
      if (!mounted.current) return
      closeAfter(() => finishSave(finish, deleting ? 'expenseDeleted' : 'expenseSaved',
        deleting ? 'expenseDeleteReadFailed' : 'expenseSaveReadFailed', failedRead))
    })
  }

  async function handleWriteFailure({ request, failure, finish, closeAfter }: {
    request: PreparedPurchase | ReviewedChange; failure: unknown; finish: Finish; closeAfter: CloseAfter
  }) {
    const apiError = failure instanceof ApiError ? failure : undefined
    const code = apiError?.code
    const deleting = request.kind === 'delete'
    const changingExisting = request.kind === 'edit' || deleting
    if (!changingExisting) {
      const next = purchase.handleFailure(request, failure)
      if (next === 'handled') return
      if (next === 'refreshRoster') {
        await refreshAfterError()
        return
      }
    } else if (apiError?.impact) {
      setImpact({ data: apiError.impact, change: request, finish: impact?.finish ?? closeAfter })
      return
    }
    if (changingExisting && apiError?.status === 409 && code === 'expense_deleted') {
      holdUntilClose()
      closeAfter(() => finish(deleting ? 'expenseAlreadyDeleted' : 'expenseEditDeleted'))
      void refreshRoom().catch(() => { /* The room shows its own read error and retry. */ })
      return
    }
    setImpact(undefined)
    if (changingExisting && apiError?.status === 0 && code === 'network_failure') {
      // Keep reviewedExpense even if sync observes the first write before retry.
      setUnconfirmed(deleting ? 'delete' : 'save')
      return
    }
    if (isAmbiguousWrite(failure)) {
      await checkReview(copy('Не вдалося підтвердити результат. Переглянь актуальні дані перед повторною спробою.',
        'Could not confirm the result. Review the current details before trying again.'))
    } else if (changingExisting && code === 'stale_expense_revision') {
      await checkReview(copy('Витрату вже оновлено. Переглянь актуальні дані перед повторною спробою.',
        'This expense has been updated. Review the current details before trying again.'))
    } else if (changingExisting && code === 'membership_changed') {
      await checkReview(apiMessage(failure))
    } else {
      const message = apiMessage(failure)
      if (code && ['expense_operation_conflict', 'room_closed', 'expense_finalized', 'expense_deleted', 'expense_not_found', 'room_not_found'].includes(code)) {
        setStopped(message)
        await refreshAfterError()
      } else if (code && ['expense_limit_reached', 'beta_add_limit', 'beta_edit_limit', 'beta_finalized'].includes(code)) {
        if (code === 'beta_edit_limit') setEditLimitRefused(true)
        else if (changingExisting) setError(message)
        // The refreshed overview also tells us when a slot becomes available again.
        await refreshAfterError()
      } else {
        setError(message)
        if (code === 'membership_changed') await refreshAfterError()
      }
    }
    setConfirmDelete(undefined)
  }

  const editsExhausted = editLimitRefused || Boolean(initial && data.expenseUsage && data.expenseUsage.edits >= expenseEditLimit)

  function deleteConfirmation(cancel: () => void, closeAfter: CloseAfter) {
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
          onClick={() => writeExpense({ kind: 'delete' }, closeAfter)}>{copy("Підтвердити видалення", "Confirm deletion")}</button>
      </div>
    </div>
  }
  const directDelete = confirmDelete === 'card'
  return <Sheet title={directDelete ? copy("Видалити витрату?", "Delete expense?") : initial ? copy("Редагувати витрату", "Edit expense") : copy("Додати витрату", "Add an expense")} variant={directDelete ? undefined : 'expense'}
    context={directDelete ? undefined : <><Icon name="people" size={17} /> <span>{room.name} · {participantCount(roster.length, language)}</span></>}
    closingDisabled={busy} onClose={closeEditor}>
    {(cancel, closeAfter) => <>
      {directDelete ? deleteConfirmation(cancel, closeAfter) : <>
      {pendingCreate && (!busy || pendingAction === 'retry') ? <section className="surface panel form-stack" aria-label={copy("Перевірка витрати", "Review expense")}>
        {attempt ? <>
          <p role="status">{copy('Збереження не підтверджено. Повтори цю спробу, щоб не додати витрату двічі.',
            'Save not confirmed. Retry this purchase to avoid adding it twice.')}</p>
          <p><bdi>{attempt.input.description}</bdi> · <strong className="money">{money(attempt.input.amount)}</strong></p>
          {memoryOnly && <p role="alert">{copy('Не перезавантажуй сторінку. Спроба зберігається лише в пам’яті.',
            'Keep this page open. The attempt is only available in memory.')}</p>}
          <button className="button primary" type="button" disabled={busy} aria-busy={busy || undefined}
            onClick={() => writeExpense({ kind: 'retry', attempt }, closeAfter)}>{copy('Повторити збереження', 'Retry save')}</button>
        </> : <p role="status">{copy('Дані спроби недоступні. Перед новою покупкою перевір список витрат.',
          'Save details are unavailable. Check the expense list before starting a new purchase.')}</p>}
        {error && <p className="field-error" role="alert">{error}</p>}
        <p>{copy('Починай нову покупку лише для іншої витрати. Попередня могла зберегтися.',
          'Only start a new purchase for a separate expense. The previous one may already be saved.')}</p>
        <button className="button soft" type="button" disabled={busy || upgradeRequired || Boolean(overviewError)} onClick={() => {
          if (isLocked()) return
          saveAttempt()
          setError('')
          if (createBlocked || unavailable) cancel()
        }}>{copy('Почати нову покупку', 'Start a new purchase')}</button>
      </section> : <>
      <ExpenseForm expense={initial} reviewedExpense={reviewedExpense} roster={roster} viewer={room.participantId}
        verifiedRoster={!unavailable && !overviewError && !data.expenseLoadError && data.syncRevision !== undefined &&
          room.membershipVersion !== undefined && room.rosterVersion !== undefined}
        profileLimitReached={data.participants.length >= retainedRoomProfileLimit} readOnly={busy || pendingMissing || (!initial && data.finalizedCount > 0) || Boolean(unavailable)}
        saving={saving} refreshingRoster={pendingAction === 'roster'}
        saveBlocked={Boolean(review) || editsExhausted || createBlocked} onRefreshRoster={unavailable || reviewRosterIncomplete ? undefined : retryRoster}
        reviewingAddition={reviewingAddition} onAddPerson={data.finalizedCount ? undefined : addPerson}
        onSave={draft => writeExpense({ kind: initial ? 'edit' : 'create', draft }, closeAfter)} />
      <div className="form-stack live-expense-feedback">
        {initial && !unavailable && !editsExhausted && data.expenseUsage && expenseEditLimit - data.expenseUsage.edits <= 5 &&
          <p role="status">{copy("Залишок редагувань:", "Edits remaining:")} {expenseEditLimit - data.expenseUsage.edits}</p>}
        {!confirmDelete && !impact && lookupFeedback}
        {!busy && unavailable && <p role="status">{unavailable}</p>}
        {!busy && !unavailable && (createBlocked || editLimitRefused && Boolean(overviewError)) && (overviewError ? <div className="form-stack">
          <p role="alert">{apiMessage(overviewError)}</p>
          <button className="button soft" type="button" onClick={() => void run('review', refreshAfterError)}>{copy("Оновити дані кімнати", "Refresh room")}</button>
        </div> : createLimit && <p role="status">{apiMessage(new ApiError(409, createLimit))}</p>)}
        {!busy && !unavailable && !error && editsExhausted && <p role="status">{apiMessage(new ApiError(409, 'beta_edit_limit'))}</p>}
        {!busy && error && <p className="field-error" role="alert">{error}</p>}
        {!busy && !confirmDelete && !pendingMissing && !unavailable && !editsExhausted && unconfirmed === 'save' &&
          <p className="field-error" role="alert">{copy('Збереження змін не підтверджено. Перевір з’єднання та збережи зміни ще раз.',
            'Could not confirm the save. Check your connection and save changes again.')}</p>}
        {review && !saving && pendingAction !== 'delete' && <section className="surface panel form-stack" aria-label={copy("Перевірка витрати", "Review expense")}>
          <p role="status">{review.notice}</p>
          {reviewRosterIncomplete ? <>
            <p role="status">{copy("Онови список людей, щоб побачити, хто оплатив і хто ділить витрату.", "Refresh the participant list to see who paid and who shares this expense.")}</p>
            {!unavailable && <button className="button soft" type="button" disabled={busy} aria-busy={pendingAction === 'roster' || undefined}
              onClick={retryRoster}>{copy("Оновити список людей", "Refresh participant list")}</button>}
          </> : reviewExpense && <ExpenseValues expense={reviewExpense} roster={roster} viewer={room.participantId} />}
          {!unavailable && (review.expense ?
            <button className="button soft" type="button" disabled={busy || reviewRosterIncomplete} onClick={() => {
              if (isLocked() || reviewRosterIncomplete) return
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
              <p>{copy("Кому переказати ·", "To send ·")} <bdi>{roster.find(({ id }) => id === entry.payerBefore)?.displayName}</bdi>
                {' → '}<bdi>{roster.find(({ id }) => id === entry.payerAfter)?.displayName}</bdi></p>}
            {(entry.beforePairs.length > 0 || entry.afterPairs.length > 0) && <div className="form-stack">
              {([[copy("Було", "Before"), entry.beforePairs], [copy("Буде", "After"), entry.afterPairs]] as const).map(([label, transfers]) => <p key={label}>
                <strong>{label}</strong>{' · '}{transfers.length ? transfers.map(({ fromParticipantId, toParticipantId, amount }, index) =>
                  <Fragment key={fromParticipantId + ':' + toParticipantId}>
                    {index > 0 && ', '}<bdi>{roster.find(({ id }) => id === fromParticipantId)?.displayName}</bdi>
                    {' → '}<bdi>{roster.find(({ id }) => id === toParticipantId)?.displayName}</bdi>{' '}{money(amount)}
                  </Fragment>)
                  : copy("Без переказів", "No transfers")}
              </p>)}
            </div>}
          </li>)}</ul>
          <div className="confirm-actions">
            <button className="button soft" type="button" onClick={cancel} disabled={busy}>{copy("Скасувати", "Cancel")}</button>
            <button className="button danger-action" type="button" disabled={busy || pendingMissing || Boolean(unavailable)} aria-busy={busy || undefined}
              onClick={() => writeExpense({ ...impact.change, confirmation: impact.data },
                notify => closeImpact(() => impact.finish(notify)))}>
              {copy("Підтвердити зміни", "Confirm changes")}
            </button>
          </div>
        </div>}
      </Sheet>}
    </>}
  </Sheet>
}
