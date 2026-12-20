import { finalizeSettlement, matchesExpenseBalances, previewSettlement, readSettlementRound, sameSettlementSelection } from './expenses/api/settlements'
import { useLayoutEffect, useRef, useState } from 'react'
import { useApiCopy, useCopy } from './language'
import { useQuery } from '@tanstack/react-query'
import { ApiError, isAmbiguousWrite, sameRoomViewer } from './api'
import type { HistorySnapshot, Membership, RefreshOverview, RoomExpense, SettlementRound } from './api'
import { useRoomMoney } from './room-currency'
import type { ParticipantView } from './participant-label'
import { CalculationPreview, ExpenseHistory, hasExpenseParticipants } from './expenses'
import { guestSession, queryClient, settlementRoundKey, settlementRoundsKey } from './guest-session'
import { ExpenseSkeleton, Icon, Sheet } from './ui'
import { useNotifications } from './notifications'
import type { NotificationEvent } from './notification-events'
import { useMounted } from './use-mounted'
import { readWhileOnline } from './read-while-online'

export type SettlementAttempt = { expenses?: readonly RoomExpense[] }
type Reconciliation = { message: string; expenses: readonly RoomExpense[]; rounds: SettlementRound[] }

const selectionOf = (expenses: readonly RoomExpense[]) =>
  expenses.map(({ id, revision }) => ({ expenseId: id, expectedRevision: revision }))
const pending = ({ deletedAt, settlementRoundId }: RoomExpense) => deletedAt === null && settlementRoundId === null
const selectionConflict = (error: unknown) => error instanceof ApiError &&
  ['settlement_selection_conflict', 'settlement_expense_not_found'].includes(error.code)
const accessLost = (error: unknown) => error instanceof ApiError &&
  ([401, 403].includes(error.status) || ['identity_changed', 'room_not_found', 'room_closed', 'beta_finalized'].includes(error.code))

function groupHistory(expenses: readonly RoomExpense[], rounds: readonly SettlementRound[]) {
  const groups = new Map(rounds.map((round) => [round.id, { round, expenses: [] as RoomExpense[] }]))
  for (const expense of expenses) {
    if (expense.deletedAt !== null || expense.settlementRoundId === null) continue
    const group = groups.get(expense.settlementRoundId)
    if (!group) return
    group.expenses.push(expense)
  }
  const history = [...groups.values()]
  if (history.every(({ round, expenses }) => expenses.length === round.expenseCount)) return history
}

export function LiveSettlementHistory({ expenses, rounds, roster, room, unavailable, loading, retry }: {
  expenses: RoomExpense[]; rounds: SettlementRound[]; roster: ParticipantView[]; room: Membership
  unavailable: boolean; loading: boolean; retry: () => void
}) {
  const copy = useCopy()
  const history = groupHistory(expenses, rounds)
  const legacy = room.closedAt === null ? [] : expenses.filter(pending)
  const missingProfiles = [...(history?.flatMap((group) => group.expenses) ?? []), ...legacy].some(
    ({ payerId, consumerIds }) => !hasExpenseParticipants(roster, payerId, consumerIds),
  )
  if (loading) return <ExpenseSkeleton label={copy("Завантажуємо історію…", "Loading history…")} />
  if (unavailable || !history || missingProfiles) return <div className="form-stack">
    <p role="alert">{copy("Не вдалося завантажити повну історію витрат.", "Could not load the full expense history.")}</p>
    <button className="button soft" type="button" onClick={retry}>{copy("Оновити історію", "Refresh history")}</button>
  </div>
  if (!history.length && !legacy.length) return <p className="muted">{copy("Ще немає порахованих витрат.", "No settled expenses yet.")}</p>
  return <div className="form-stack">
    {history.map(({ round, expenses }) => <section className="form-stack" key={round.id}>
      {history.length > 1 && <h3>{copy("Підрахунок №", "Settlement #")}{round.sequence}</h3>}
      <ExpenseHistory expenses={expenses} roster={roster} viewer={room.participantId} />
    </section>)}
    {legacy.length > 0 && <section className="form-stack">
      <h3>{copy("Витрати до закриття кімнати", "Expenses before the room closed")}</h3>
      <p className="muted">{copy("Ці витрати були збережені без підрахунку. Доступні лише для перегляду.", "These expenses were saved without a settlement. They’re read-only.")}</p>
      <ExpenseHistory expenses={legacy} roster={roster} viewer={room.participantId} />
    </section>}
  </div>
}

export function LiveSettlementDialog({ guest, room, roster, snapshot: initialSnapshot, recovery, expenses, hasHistory, roomUnavailable, onClose, onAttempt, onSaved,
  refreshRoom, refreshHistory }: {
  guest: string; room: Membership; roster: ParticipantView[]; snapshot?: readonly RoomExpense[]; recovery?: SettlementAttempt
  expenses: readonly RoomExpense[]; hasHistory: boolean; roomUnavailable: boolean; onClose: () => void; onAttempt: (attempt?: SettlementAttempt) => void
  onSaved: (expenses: readonly RoomExpense[], finish: (event: NotificationEvent) => (() => void) | undefined) => Promise<() => void>
  refreshRoom: RefreshOverview; refreshHistory: () => Promise<HistorySnapshot>
}) {
  const money = useRoomMoney()
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const { begin } = useNotifications()
  const openedRoom = useRef(room).current
  const [{ snapshot, refreshCount }, setSelection] = useState({ snapshot: initialSnapshot, refreshCount: 0 })
  const summary = useRef<HTMLParagraphElement>(null)
  const [accessFailure, setAccessFailure] = useState('')
  const [attempt, setAttempt] = useState(recovery)
  const [result, setResult] = useState<Reconciliation>()
  const [pendingAction, setPendingAction] = useState<'finalize' | 'review' | 'roster' | 'preview' | 'refresh'>()
  const busy = Boolean(pendingAction)
  const closingAfterWrite = useRef(false)
  const [error, setError] = useState('')
  const [invalidated, setInvalidated] = useState(false)
  const lock = useRef(false)
  const mounted = useMounted()
  const selection = selectionOf(snapshot ?? [])
  const rosterMissing = snapshot?.some(({ payerId, consumerIds }) => !hasExpenseParticipants(roster, payerId, consumerIds))
  useLayoutEffect(() => {
    if (refreshCount > 0) summary.current?.focus({ preventScroll: true })
  }, [refreshCount])
  const byId = new Map(expenses.map((expense) => [expense.id, expense]))
  const changes = snapshot?.flatMap((saved) => {
    const current = byId.get(saved.id)
    const reason = !current ? copy("Більше недоступна", "No longer available") : current.deletedAt !== null ? copy("Видалено", "Deleted") :
      current.settlementRoundId !== null ? copy("Пораховано", "Settled") : current.revision !== saved.revision ? copy("Змінено", "Changed") : ''
    return reason ? [{ id: saved.id, description: saved.description, reason }] : []
  }) ?? []
  const pendingCount = expenses.filter(pending).length
  const finalized = hasHistory && pendingCount === 0
  const changed = changes.length > 0 || (snapshot !== undefined && pendingCount !== snapshot.length)
  const closed = room.closedAt !== null
  const viewerChanged = !sameRoomViewer(openedRoom, room)
  const preview = useQuery({
    queryKey: [...settlementRoundsKey(guest, room.id), 'preview', selection, snapshot?.map(({ allocationPolicy }) => allocationPolicy),
      room.membershipVersion, room.rosterVersion, refreshCount],
    enabled: Boolean(snapshot?.length && !attempt && !closed && !finalized && !viewerChanged &&
      !roomUnavailable && !accessFailure && !changed && !invalidated),
    refetchOnMount: 'always',
    retry: false,
    queryFn: async ({ signal }) => {
      const response = await guestSession.scoped(guest, (actor) => previewSettlement({
        guest: actor, roomId: room.id, selection, signal, intent: room,
      }), signal)
      if (!snapshot || !matchesExpenseBalances(snapshot, response.balances)) throw new ApiError(200, 'invalid_response')
      if (rosterMissing) await Promise.allSettled([readWhileOnline(() => refreshRoom())])
      return response
    },
  })
  const blocked = closed || finalized || viewerChanged || Boolean(accessFailure) || accessLost(preview.error)
  const obsolete = invalidated || changed || selectionConflict(preview.error)
  const needsRefresh = obsolete || roomUnavailable
  const checkingPreview = !busy && !blocked && !obsolete && !preview.isError && preview.isFetching
  const canFinalize = room.isOrganizer && Boolean(snapshot?.length) && !attempt && !busy && !blocked && !roomUnavailable &&
    !obsolete && !rosterMissing && preview.isSuccess && preview.isFetchedAfterMount && !preview.isFetching

  async function run(kind: NonNullable<typeof pendingAction>, action: () => Promise<void>) {
    if (lock.current) return
    lock.current = true
    setPendingAction(kind)
    setError('')
    try { await action() }
    finally {
      if (!closingAfterWrite.current) {
        lock.current = false
        setPendingAction(undefined)
      }
    }
  }

  function refreshSelection() {
    if (blocked || !needsRefresh) return
    void run('refresh', async () => {
      setInvalidated(true)
      try {
        if (!navigator.onLine) {
          setError(copy("Не вдалося оновити підрахунок. Спробуй ще раз.", "Could not refresh the settlement. Try again."))
          return
        }
        const current = await readWhileOnline(() => refreshRoom(undefined, { retry: false }))
        if (!mounted.current) return
        if (!sameRoomViewer(openedRoom, current.room)) throw new ApiError(409, 'identity_changed')
        if (current.room.closedAt !== null) throw new ApiError(409, 'room_closed')
        if (current.expenseLoadError) throw current.expenseLoadError
        if (current.finalizedCount && !current.pending.length) throw new ApiError(409, 'beta_finalized')
        // A fresh key requires a server preview even if a previous selection had identical revisions.
        setSelection(previous => ({ snapshot: current.pending, refreshCount: previous.refreshCount + 1 }))
        setInvalidated(false)
      } catch (failure) {
        if (!mounted.current) return
        if (accessLost(failure)) setAccessFailure(apiMessage(failure))
        else setError(copy("Не вдалося оновити підрахунок. Спробуй ще раз.", "Could not refresh the settlement. Try again."))
      }
    })
  }

  async function reconcile(uncertain: SettlementAttempt) {
    setResult(undefined)
    try {
      const { expenses: displayedPending, finalized, rounds, details } = await readWhileOnline(refreshHistory)
      if (!mounted.current) return
      const currentPending = details.room.closedAt === null ? displayedPending : []
      const current = [...displayedPending, ...finalized]
      const history = groupHistory(current, rounds)
      if (!history) throw new ApiError(200, 'invalid_response')
      let message: string = copy("Переглянь поточні витрати та збережені підрахунки перед новою спробою.", "Review current expenses and saved settlements before trying again.")
      let relevant = current.filter(({ deletedAt }) => deletedAt === null)
      let relevantRounds = rounds
      if (uncertain.expenses) {
        const original = selectionOf(uncertain.expenses)
        const ids = new Set(original.map(({ expenseId }) => expenseId))
        relevant = current.filter(({ id }) => ids.has(id))
        const linkedRounds = new Set(relevant.map(({ settlementRoundId }) => settlementRoundId))
        relevantRounds = rounds.filter(({ id }) => linkedRounds.has(id))
        const matchingRound = history.find(({ expenses }) => sameSettlementSelection(original, selectionOf(expenses)))
        if (matchingRound) {
          const { id, sequence } = matchingRound.round
          const detail = await readWhileOnline(disconnect => queryClient.fetchQuery({
            queryKey: settlementRoundKey(guest, room.id, id),
            retry: false,
            queryFn: ({ signal }) => {
              const active = AbortSignal.any([signal, disconnect])
              return guestSession.scoped(guest, actor => readSettlementRound(actor, room.id, id, active), active)
            },
            staleTime: Infinity,
          }))
          if (!mounted.current) return
          if (!sameSettlementSelection(original, detail.selection)) throw new ApiError(200, 'invalid_response')
          message = copy(
            `Усі вибрані витрати збережено разом у підрахунку №${sequence}. Чи створено його саме цим запитом, невідомо.`,
            `All selected expenses were saved in settlement #${sequence}. We couldn’t verify whether this request created it.`,
          )
        } else if (sameSettlementSelection(original, selectionOf(currentPending.filter(({ id }) => ids.has(id))))) {
          message = copy("Вибрані витрати ще очікують підрахунку.", "The selected expenses are still waiting to be settled.")
        } else {
          message = copy("Серед вибраних витрат є пораховані, змінені або видалені.", "Some selected expenses have been settled, changed, or deleted.")
        }
      }
      setResult({ message, expenses: relevant, rounds: relevantRounds })
    } catch {
      if (!mounted.current) return
      setError(copy("Не вдалося визначити результат підрахунку. Онови стан перед новою спробою.", "Could not determine the settlement result. Refresh before trying again."))
    }
  }

  function finalize(closeAfter: (notify: () => void) => void) {
    if (!canFinalize || !snapshot) return
    void run('finalize', async () => {
      const finish = begin(guest)
      const uncertain = { expenses: snapshot }
      onAttempt(uncertain)
      try {
        await guestSession.scoped(guest,
          (actor) => finalizeSettlement({
            guest: actor, roomId: room.id, selection, participantId: room.participantId, intent: room,
            confirmDeparted: preview.data?.departedNames?.length ? true : undefined,
          }))
      } catch (failure) {
        if (!mounted.current) return
        if (isAmbiguousWrite(failure)) {
          setAttempt(uncertain)
          await reconcile(uncertain)
        } else {
          if (!(failure instanceof ApiError && failure.code === 'identity_changed')) onAttempt()
          setInvalidated(true)
          if (accessLost(failure)) setAccessFailure(apiMessage(failure))
          else setError(apiMessage(failure))
          await Promise.allSettled([readWhileOnline(refreshHistory)])
        }
        return
      }
      if (!mounted.current) return
      closingAfterWrite.current = true
      onAttempt()
      const notify = await onSaved(snapshot, finish)
      if (mounted.current) closeAfter(notify)
    })
  }

  const reviewAttempt = pendingAction === 'finalize' ? undefined : attempt
  return <Sheet title={reviewAttempt ? copy("Стан підрахунку", "Settlement status") : room.isOrganizer ? copy("Порахувати всі витрати?", "Settle all expenses?") : copy("Попередній підрахунок", "Settlement preview")}
    closingDisabled={busy} onClose={onClose}>
    {(close, closeAfter) => <div className="form-stack confirm-calculation">
      {reviewAttempt ? <>
        <p>{copy("Не вдалося підтвердити результат запиту. Перевір збережений стан перед новим підрахунком.", "Could not confirm the result. Check the saved state before starting a new settlement.")}</p>
        {result && <>
          <p role="status">{result.message}</p>
          {result.rounds.length > 0 && <p>{copy("Збережені підрахунки ·", "Saved settlements ·")} {result.rounds.map(({ sequence }) => '№' + sequence).join(', ')}</p>}
          <ul className="list confirm-items" aria-label={copy("Поточний стан витрат", "Current expense status")} tabIndex={0}>
            {result.expenses.map((expense) => <li key={expense.id}>
              {expense.description} · <strong>{money(expense.amount)}</strong> · {expense.deletedAt !== null ? copy("Видалено", "Deleted") :
                expense.settlementRoundId ? copy("Пораховано", "Settled") : closed ? copy("Лише перегляд", "Read-only") : copy("Очікує підрахунку", "Unsettled")}
            </li>)}
          </ul>
          <button className="button primary" type="button" disabled={busy} onClick={() => {
            if (lock.current) return
            onAttempt()
            close()
          }}>{copy("Переглянув стан", "I’ve reviewed the status")}</button>
        </>}
        {!result && <button className="button soft" type="button" disabled={busy} aria-busy={pendingAction === 'review' || undefined}
          onClick={() => void run('review', () => reconcile(reviewAttempt))}>{copy("Оновити стан", "Refresh status")}</button>}
      </> : snapshot && <>
        {rosterMissing ? <div className="form-stack">
          <p role="status">{copy("Онови список людей, щоб переглянути всі частки.", "Refresh the participant list to see everyone’s share.")}</p>
          <button className="button soft" type="button" disabled={busy} aria-busy={pendingAction === 'roster' || undefined} onClick={() => void run('roster', async () => {
            try { await readWhileOnline(() => refreshRoom()) }
            catch { setError(copy("Не вдалося оновити список людей.", "Could not refresh the participant list.")) }
          })}>{copy("Оновити список людей", "Refresh participant list")}</button>
        </div> : <CalculationPreview expenses={snapshot} roster={roster} viewer={room.participantId} summaryRef={summary} />}
        <p className="calculation-warning"><Icon name="lock" size={18} /> {room.isOrganizer
          ? hasHistory
            ? copy("Після підтвердження решту витрат уже не можна буде змінити.", "Once confirmed, the remaining expenses can no longer be changed.")
            : copy("Це єдиний підрахунок у кімнаті. Після підтвердження додавати чи змінювати витрати буде неможливо.", "This is the room’s only settlement. Once confirmed, expenses can no longer be added or changed.")
          : copy("Підрахунок підтверджує організатор кімнати.", "The room organizer confirms the settlement.")}</p>
        {preview.data?.departedNames?.length ? <p className="calculation-warning">
          {copy("У вибраних витратах є люди, які вже вийшли з кімнати (", "Some people in the selected expenses have left the room (")}{preview.data.departedNames.map((name, index) =>
            <span key={name}>{index > 0 && ', '}<bdi>{name}</bdi></span>)}{copy("). Їхні частки залишаться в розрахунках.", "). Their shares will remain in the settlement.")}
        </p> : null}
        {!busy && blocked && <p role="alert">{accessFailure || (accessLost(preview.error) ? apiMessage(preview.error) :
          apiMessage(new ApiError(409, closed ? 'room_closed' : finalized ? 'beta_finalized' : 'membership_changed')))}</p>}
        {!blocked && needsRefresh && <div className="form-stack">
          <p role="alert">{error || (roomUnavailable
            ? copy("Не вдалося оновити дані кімнати.", "Could not refresh the room.")
            : copy("Вибрані витрати змінилися. Онови підрахунок і перевір нові суми.", "The selected expenses have changed. Refresh the settlement and review the new amounts."))}</p>
          <button className="button settlement-refresh" type="button" aria-disabled={busy || undefined}
            aria-busy={pendingAction === 'refresh' || undefined} onClick={refreshSelection}>
            {copy("Оновити підрахунок", "Refresh settlement")}
          </button>
        </div>}
        {!blocked && !needsRefresh && (preview.isError || pendingAction === 'preview') && <div className="form-stack">
          {!busy && <p role="alert">{copy("Не вдалося перевірити вибрані витрати.", "Could not verify the selected expenses.")} {apiMessage(preview.error)}</p>}
          <button className="button soft" type="button" disabled={busy || preview.isFetching} aria-busy={pendingAction === 'preview' || undefined}
            onClick={() => void run('preview', async () => {
              try { await readWhileOnline(() => preview.refetch()) }
              catch (failure) { setError(apiMessage(failure)) }
            })}>{copy("Повторити перевірку", "Try again")}</button>
        </div>}
        {!busy && changes.length > 0 && <ul className="list" aria-label={copy("Зміни у вибраних витратах", "Changes to selected expenses")}>
          {changes.map(({ id, description, reason }) => <li key={id}>{description} · {reason}</li>)}
        </ul>}
        <div className="confirm-actions">
          <button className="button soft" type="button" disabled={busy} onClick={close}>{room.isOrganizer ? copy("Скасувати", "Cancel") : copy("Закрити", "Close")}</button>
          {room.isOrganizer && <button className="button primary" type="button" disabled={!canFinalize} aria-busy={checkingPreview || pendingAction === 'finalize' || undefined}
            onClick={() => finalize(closeAfter)}>{copy("Підтвердити розрахунок", "Confirm settlement")}</button>}
        </div>
      </>}
      {!busy && error && (attempt || (!blocked && !needsRefresh)) && <p className="field-error" role="alert">{error}</p>}
    </div>}
  </Sheet>
}
