import { useEffect, useMemo, useLayoutEffect, useRef, useState } from 'react'
import { Link, useLocation, useNavigate } from 'react-router'
import { useCopy, useLanguage } from './language'
import { generateRoomCode } from '../domain/room-codes'
import { newParticipantName, participantName } from '../domain/room-names'
import { newAllocationPolicy, personalTransfers } from '../domain/settlement'
import { demoCalculationPairs, demoExpenseInEnglish, fixtureRoom, money, roomFinance, self, settlementExamplesRoom } from './demo'
import { participantCount } from './participant-count'
import type { DemoExpense, DemoPerson, DemoRoom } from './demo'
import { CalculationPreview, ExpenseBreakdown, ExpenseForm, ExpenseHistory, Expenses } from './expenses'
import { Participants } from './participants'
import { CreateRoomForm, PreviewJoinForm } from './rooms/EntryForm'
import type { CreateRoomInput } from './rooms/EntryForm'
import { InvitationContent, Landing } from './room-entry'
import { CalculationResults } from './calculations'
import { Icon, LoadingPrompt, PurchaseIcon, RoomSkeleton, Sheet, useLoadingPromptDelay } from './ui'
import { useNotifications } from './notifications'
import { defaultRoomCurrency } from '../domain/room-currency'
import { RoomCurrencyContext } from './room-currency'

const previewViews = [
  ['#walkthrough/start', 'Почати або скинути повне демо', 'Start or reset the full demo'],
  ['#expenses', 'Витрати', 'Expenses'],
  ['#debts', 'Мої розрахунки', 'My balances'],
  ['#receivable/debts', 'Мені мають переказати', 'Owed to me'],
  ['#examples/debts', 'Приклади розрахунків', 'Settlement examples'],
  ['#welcome', 'Створити кімнату', 'Create a room'],
  ['#join', 'Приєднатися', 'Join'],
  ['#participants', 'Люди', 'People'],
  ['#empty/expenses', 'Порожня кімната', 'Empty room'],
  ['#closed/expenses', 'Закрита кімната', 'Closed room'],
  ['#recovery', 'Відновити доступ', 'Recover access'],
  ['#loading', 'Завантаження', 'Loading'],
  ['#error', 'Помилка', 'Error'],
] as const

type Dialog = 'expense' | 'calculations' | 'history' | 'confirm' | 'participants' | 'invite' | 'recovery' | 'delete'

const titles: Record<Dialog, readonly [string, string]> = {
  expense: ['Додати витрату', 'Add an expense'], participants: ['Люди', 'People'],
  calculations: ['Мої розрахунки', 'My balances'], history: ['Вже пораховані', 'Settled expenses'],
  confirm: ['Порахувати витрати?', 'Settle expenses?'], invite: ['Запросити друзів', 'Invite friends'],
  recovery: ['Відновити доступ', 'Recover access'], delete: ['Видалити кімнату?', 'Delete room?'],
}

const roomActions = [
  { id: 'participants', label: titles.participants, icon: 'people' },
  { id: 'invite', label: titles.invite, icon: 'link' },
  { id: 'recovery', label: ['Відновлення доступу', 'Access recovery'], icon: 'lock' },
  { id: 'delete', label: ['Видалити кімнату', 'Delete room'], icon: 'trash' },
] as const

function demoRoute(hash: string) {
  const [mode, subsection] = hash.slice(1).split('/')
  const destination = subsection ?? mode
  return { mode, subsection, opensCalculations: destination === 'debts' || destination === 'settlements' }
}

export function App({ onNavigationFailure }: { onNavigationFailure: (message: string) => void }) {
  const copy = useCopy()
  const language = useLanguage()
  const { hash, search } = useLocation()
  const go = useNavigate()
  const route = useMemo(() => demoRoute(hash), [hash])
  function openSection(fragment: string, replace = false) {
    void go({ search, hash: fragment }, { replace })
  }
  const [sheet, setSheet] = useState<Dialog | { expenseId: string } | null>(() => route.opensCalculations ? 'calculations' : null)
  const [menuOpen, setMenuOpen] = useState(false)
  const nextRoomAction = useRef<Dialog | null>(null)
  const [calculation, setCalculation] = useState<DemoExpense[]>([])
  const [calculationError, setCalculationError] = useState('')
  const finalizationComplete = useRef(false)
  const historyButton = useRef<HTMLButtonElement>(null)
  const { begin } = useNotifications()
  const [actionNote, setActionNote] = useState('')
  const [fixture, setFixture] = useState(fixtureRoom)
  const [examplesRoom, setExamplesRoom] = useState(settlementExamplesRoom)
  const [walkthroughRoom, setWalkthroughRoom] = useState<DemoRoom | null>(null)
  const [walkthroughCode, setWalkthroughCode] = useState('')
  const [fixtureCode] = useState(generateRoomCode)
  const demoAttempts = useRef({ minute: -1, count: 0 })
  const landing = route.mode === '' || route.mode === 'home'
  const walkthrough = route.mode === 'walkthrough'
  const examples = route.mode === 'examples'
  const start = route.mode === 'welcome' || (walkthrough && route.subsection === 'start')
  const join = route.mode === 'join' || (walkthrough && route.subsection === 'join' && Boolean(walkthroughRoom))
  const missingInvite = walkthrough && !walkthroughRoom && !start
  const room = walkthrough ? walkthroughRoom ?? fixtureRoom : examples ? examplesRoom : fixture
  const updateRoom = (update: (room: DemoRoom) => DemoRoom) => {
    if (walkthrough) setWalkthroughRoom((current) => current && update(current))
    else if (examples) setExamplesRoom(update)
    else setFixture(update)
  }
  const { roster, expenses: expenseRows } = room
  const roomName = walkthrough ? room.name : examples
    ? copy(room.name, 'Settlement examples')
    : copy(room.name, 'Weekend in the Carpathians')
  const displayExpense = (expense: DemoExpense) => !walkthrough && language === 'en'
    ? demoExpenseInEnglish(expense, examples ? settlementExamplesRoom : fixtureRoom)
    : expense
  const pending = expenseRows.filter(({ round }) => round === undefined)
  const closed = route.mode === 'closed'
  const empty = route.mode === 'empty' || (walkthrough && expenseRows.length === 0)
  const viewer = route.mode === 'receivable' ? 'nina' : room.viewer
  const finance = roomFinance({ ...room, expenses: empty ? [] : expenseRows.map(displayExpense) })
  const { outgoingTransfers, incomingTransfers } = personalTransfers(finance.suggestions, viewer)
  const transferCount = outgoingTransfers.length + incomingTransfers.length
  const loading = route.mode === 'loading'
  const showLoadingPrompt = useLoadingPromptDelay(loading)
  const failed = route.mode === 'error'
  const routeSheet = route.mode === 'participants' || route.mode === 'recovery' ? route.mode : null
  const openedExpense = sheet && typeof sheet === 'object' ? expenseRows.find(({ id }) => id === sheet.expenseId) : undefined
  const currentSheet = typeof sheet === 'string' ? sheet : routeSheet
  const editing = openedExpense && openedExpense.round === undefined && !closed ? openedExpense : undefined
  const expenseForm = currentSheet === 'expense' || Boolean(editing)
  const sheetTitle = openedExpense ? editing ? copy("Редагувати витрату", "Edit expense") : copy("Деталі витрати", "Expense details") : currentSheet && copy(...titles[currentSheet])
  const roomVisible = !landing && !start && !join && !missingInvite && !loading && !failed && route.mode !== 'preview'
  const scopedRoute = walkthrough || examples || closed || route.mode === 'empty' || route.mode === 'receivable'
  const roomScope = !roomVisible ? null : scopedRoute ? route.mode : 'example'
  const roomCount = participantCount(roster.length, language)
  const menuItems = roomActions.filter(({ id }) => {
    if (id === 'invite') return !closed && !examples
    if (id === 'delete') return !closed && viewer === self
    return true
  })
  const sectionHref = (id: string) => `#${scopedRoute ? route.mode + '/' : ''}${id}`
  const openSheet = setSheet

  // Remove the old modal in the same commit that focuses the destination heading.
  const [previousHash, setPreviousHash] = useState(hash)
  if (previousHash !== hash) {
    setPreviousHash(hash)
    setActionNote('')
    setMenuOpen(false)
    setSheet(route.opensCalculations ? 'calculations' : null)
  }
  useLayoutEffect(() => { nextRoomAction.current = null }, [hash])
  useEffect(() => {
    if (route.mode === 'walkthrough' && route.subsection === 'start') setWalkthroughRoom(null)
  }, [route])
  const navigationMessage = missingInvite
    ? copy('Запрошення недоступне. Створи кімнату й відкрий його в цій самій вкладці.', 'Invitation unavailable. Create a room and open the invitation in the same tab.')
    : copy('Не вдалося відкрити кімнату.', 'Could not open the room.')
  useEffect(() => {
    if (!missingInvite && !failed) return
    onNavigationFailure(navigationMessage)
  }, [missingInvite, failed, navigationMessage, onNavigationFailure])

  useLayoutEffect(() => {
    if ((start || join || walkthrough || route.mode === 'home') && !route.opensCalculations) {
      document.querySelector<HTMLElement>('#main h1')?.focus()
    }
  }, [route, start, join, walkthrough])

  function finalize(close: () => void) {
    const isCurrent = (current: DemoRoom) => calculation.every((expense) => current.expenses.includes(expense) && expense.round === undefined)
    if (closed || !calculation.length || !isCurrent(room)) {
      setCalculationError(copy("Вибрані витрати змінилися. Перевір їх і спробуй ще раз.", "The selected expenses have changed. Check them and try again."))
      return
    }
    updateRoom((current) => {
      if (!isCurrent(current)) return current
      const round = Math.max(0, ...current.expenses.map((row) => row.round ?? 0)) + 1
      return { ...current, expenses: current.expenses.map((row) => calculation.includes(row) ? { ...row, round } : row) }
    })
    finalizationComplete.current = true
    close()
  }

  function addPerson(name: string) {
    const member: DemoPerson = { id: crypto.randomUUID(), name, role: 'Вільний профіль', claimed: false }
    updateRoom((current) => ({ ...current, roster: [...current.roster, member] }))
    return member
  }

  function createRoom({ name, displayName, currency }: CreateRoomInput) {
    const organizer: DemoPerson = { id: self, name: displayName, role: 'Організатор', claimed: true }
    const prepared: DemoPerson = { id: 'sofia', name: 'Софія', role: 'Вільний профіль', claimed: false }
    setWalkthroughRoom({ name, currency, viewer: self, expenses: [],
      roster: participantName(displayName)?.normalized === participantName(prepared.name)?.normalized ? [organizer] : [organizer, prepared] })
    let code = generateRoomCode()
    while (code === fixtureCode) code = generateRoomCode()
    setWalkthroughCode(code)
    openSection('#walkthrough/expenses')
  }

  function findDemoRoom(code: string) {
    const minute = Math.floor(Date.now() / 60_000)
    if (demoAttempts.current.minute !== minute) demoAttempts.current = { minute, count: 0 }
    if (demoAttempts.current.count >= 12) return { error: copy("Забагато спроб. Спробуй ще раз за хвилину.", "Too many attempts. Try again in a minute.") }
    demoAttempts.current.count++
    if (walkthroughRoom && code === walkthroughCode) return { href: '#walkthrough/join' }
    if (code === fixtureCode) return { href: '#join' }
    return { error: copy("Кімната недоступна. Перевір код і спробуй ще раз.", "Room unavailable. Check the code and try again.") }
  }

  function joinRoom(identity: { id: string } | { name: string }) {
    let member: DemoPerson
    if ('id' in identity) {
      const profile = roster.find(({ id, claimed }) => id === identity.id && !claimed)
      if (!profile) return copy("Це ім’я вже зайняте. Вибери інше або додай своє.", "This name is taken. Choose another or add your own.")
      member = { ...profile, claimed: true, role: 'У кімнаті' }
    } else {
      if (roster.some(({ name }) => participantName(name)?.normalized === participantName(identity.name)?.normalized)) {
        return copy("Таке ім’я вже є в кімнаті. Вибери його, якщо воно доступне, або введи інше.", "This name is already in the room. Choose it if available or enter a different name.")
      }
      member = { id: crypto.randomUUID(), name: identity.name, role: 'У кімнаті', claimed: true }
    }
    updateRoom((current) => ({ ...current, viewer: member.id,
      roster: 'id' in identity ? current.roster.map((person) => person.id === member.id ? member : person) : [...current.roster, member] }))
    openSection(sectionHref('expenses'))
  }


  return <RoomCurrencyContext.Provider value={room.currency ?? defaultRoomCurrency}>
    <a className="skip-link" href="#main" onClick={(event) => { event.preventDefault(); document.getElementById('main')?.focus() }}>{copy("До вмісту", "Skip to content")}</a>
    <header className={`topbar${roomVisible ? ' room-topbar' : ''}`}>
      <div className="topbar-inner">
        <Link to={{ hash: '#home', search }} className="brand"><img src="/brand/splitparty-mark.svg" alt="" width="32" height="32" /> <span>SplitParty</span></Link>
        {roomVisible && <button className="icon-button" type="button" aria-label={copy("Меню кімнати", "Room menu")} aria-haspopup="dialog"
          aria-expanded={menuOpen} onClick={(event) => { event.currentTarget.focus(); setMenuOpen(true) }}><Icon name="more" /></button>}
      </div>
      {menuOpen && <Sheet variant="room-menu" title={copy("Меню кімнати", "Room menu")} onClose={() => {
        setMenuOpen(false)
        if (nextRoomAction.current) setSheet(nextRoomAction.current)
        nextRoomAction.current = null
      }}>
        {(close) => <div className="room-options">
          {menuItems.map(({ id, label, icon }) => <button key={id} type="button" className={`room-option ${id === 'delete' ? 'danger-action' : 'navigation-action'}`}
            onClick={() => { nextRoomAction.current = id; close() }}><Icon name={icon} size={19} /> {copy(label[0], label[1])}<Icon name="chevron" size={16} /></button>)}
        </div>}
      </Sheet>}
    </header>
    {landing || missingInvite || failed ? <Landing demo findRoom={findDemoRoom} /> :
      loading ? <><RoomSkeleton />{showLoadingPrompt
        ? <LoadingPrompt title={copy("Відкриваємо кімнату", "Opening room")} status={copy("Завантажуємо кімнату…", "Loading room…")}
          icon="lock" actionLabel={copy("До кімнати", "Back to room")} cancel={() => { openSection('#expenses') }} />
        : <p className="sr-only" role="status">{copy("Відкриваємо кімнату…", "Opening room…")}</p>}</> :
      start ? <CreateRoomForm parseRoomName={value => newParticipantName(value)?.display}
        onCreate={createRoom} /> : join ?
      <PreviewJoinForm room={room} onJoin={joinRoom} /> :
      <main className={`workspace${roomVisible ? ' workspace-room' : ''}`} id="main" tabIndex={-1}>
        {route.mode === 'preview' ? <section className="surface panel preview-index">
          <h1>{copy("Демо-сценарії", "Demo scenarios")}</h1>
          <Link className="text-action" to={{ hash: '#home', search }}>{copy("Демо · вхід до кімнати", "Demo · join a room")}</Link>
          <ul className="list">{previewViews.map(([href, uk, en]) => <li key={href}><Link className="text-action" to={{ hash: href, search }}>{copy(uk, en)}</Link></li>)}</ul>
        </section> : <>
          <div className="room-header">
            <div className="room-heading"><h1 tabIndex={-1}>{roomName}</h1><p><Icon name="people" size={17} /> {roomCount}</p></div>
            <span className="illustration gathering-art" aria-hidden="true" />
          </div>
          {(walkthrough || viewer !== self && route.mode !== 'receivable') && <p className="room-identity">{copy("Я в кімнаті", "I’m in the room")}<span className="sr-only"> {copy("як", "as")} {roster.find(({ id }) => id === viewer)?.name}</span></p>}
          {closed && <p className="closed-note"><Icon name="lock" size={17} /> {copy("Кімнату закрито. Можна переглядати витрати й свої розрахунки.", "This room is closed. You can still view expenses and balances.")}</p>}
          <Expenses key={roomScope} empty={empty} closed={closed} expenses={expenseRows.map(displayExpense)} roster={roster} viewer={viewer}
            onInvite={!closed && !examples ? () => openSheet('invite') : undefined}
            onAdd={() => openSheet('expense')} onCalculate={(selection) => {
              setCalculation(expenseRows.filter(row => selection.some(({ id }) => id === row.id)))
              setCalculationError('')
              openSheet('confirm')
            }} onOpen={(expenseId) => openSheet({ expenseId })} />
          <div className="room-destinations">
            <button className="button navigation-action room-destination history-entry" ref={historyButton} type="button" aria-haspopup="dialog" aria-expanded={currentSheet === 'history'}
              onClick={() => openSheet('history')}>
              <span className="item-icon tone-sage"><Icon name="receipt" /></span>
              <span>{copy("Вже пораховані ·", "Settled expenses ·")} {finance.finalized.length}</span>
            </button>
            <button className="button navigation-action room-destination calculations-entry" type="button" aria-haspopup="dialog" aria-expanded={currentSheet === 'calculations'}
              aria-description={transferCount > 0 ? copy(`Відкритих переказів: ${transferCount}`, `Open transfers: ${transferCount}`) : undefined}
              onClick={() => openSheet('calculations')}>
              <span className="item-icon tone-lavender"><Icon name="wallet" /></span>
              <span>{copy("Мої розрахунки", "My balances")}{transferCount > 0 && <span aria-hidden="true"> · {transferCount}</span>}</span>
            </button>
          </div>
        </>}
      </main>}
    {!landing && <footer className={`workspace footer${roomVisible ? ' room-footer' : ''}`}>
      {roomVisible && <span className="illustration confetti-art" aria-hidden="true" />}
      <span>{walkthrough ? copy("Демо · лише в цій вкладці", "Demo · this tab only") : copy("Демо · приклад кімнати", "Demo · sample room")}</span>
    </footer>}
    {sheetTitle ? <Sheet key={`${route.mode}/${route.subsection ?? ''}:${openedExpense?.id ?? currentSheet}`} title={sheetTitle}
      scrollLabel={currentSheet === 'history' ? copy("Список витрат", "Expense list") : undefined}
      variant={expenseForm ? 'expense' : currentSheet === 'calculations' || currentSheet === 'history' ? 'room-detail' : undefined}
      context={expenseForm ? `${roomName} · ${roomCount}` : undefined} onClose={() => {
      setSheet(null)
      setActionNote('')
      if (routeSheet) openSection('#expenses')
      if (currentSheet === 'calculations' && route.opensCalculations) {
        openSection(sectionHref('expenses'), true)
      }
      if (currentSheet === 'confirm' && finalizationComplete.current) {
        finalizationComplete.current = false
        historyButton.current?.focus({ preventScroll: true })
        begin()('roundSaved')
      }
    }}>
      {(close, closeAfter) => <>
        {expenseForm && <ExpenseForm expense={editing} roster={roster} viewer={viewer} walkthrough={walkthrough} onAddPerson={addPerson} onSave={(draft) => {
          if (!editing && !walkthrough) { setActionNote(copy("Це демо. Витрату не збережено.", "Demo only. The expense wasn’t saved.")); return }
          const finish = begin()
          const id = editing?.id ?? crypto.randomUUID()
          updateRoom((current) => ({ ...current, expenses: editing ?
            current.expenses.map((row) => row.id === id && row.round === undefined ? { ...row, ...draft } : row) :
            [{ ...draft, id, allocationPolicy: newAllocationPolicy }, ...current.expenses] }))
          closeAfter(() => { finish('demoExpenseSaved') })
        }} />}
        {openedExpense && !editing && <div className="form-stack">
          <div className="expense-record-heading">
            <div className="expense-record-name"><PurchaseIcon /><h3>{displayExpense(openedExpense).description}</h3></div>
            <strong className="money">{money(openedExpense.amount, room.currency)}</strong>
          </div>
          <p className="expense-state">{openedExpense.round === undefined ? copy("Ще не пораховано", "Unsettled") : copy("Пораховано", "Settled")} {copy("· лише перегляд", "· read-only")}</p>
          <ExpenseBreakdown expense={openedExpense} roster={roster} viewer={viewer} />
        </div>}
        {currentSheet === 'confirm' && <div className="form-stack confirm-calculation">
          <CalculationPreview expenses={calculation.map(displayExpense)} roster={roster} viewer={viewer} />
          <p className="calculation-warning"><Icon name="lock" size={18} /> {copy("Після підтвердження ці витрати більше не можна буде змінити.", "These expenses are locked once you confirm.")}</p>
          {calculationError && <p className="field-error" role="alert">{calculationError}</p>}
          <div className="confirm-actions">
            <button className="button soft" type="button" onClick={close}>{copy("Скасувати", "Cancel")}</button>
            <button className="button primary" type="button" onClick={() => finalize(close)}>{copy("Підтвердити розрахунок", "Confirm settlement")}</button>
          </div>
        </div>}
        {currentSheet === 'history' && (finance.finalized.length > 0 ? <>
          <ExpenseHistory expenses={finance.finalized} roster={roster} viewer={viewer} />
        </> :
          <p className="muted">{copy("Ще немає порахованих витрат.", "No settled expenses yet.")}</p>)}
        {currentSheet === 'calculations' && <CalculationResults pairs={demoCalculationPairs(finance,roster,viewer)}
          hasFinalized={finance.finalized.length>0} pending={!empty && pending.length>0} closed={closed} close={close} />}
        {currentSheet === 'participants' && <Participants roster={roster} viewer={viewer} />}
        {currentSheet === 'invite' && <InvitationContent code={walkthrough ? walkthroughCode : fixtureCode}
          href={walkthrough ? '#walkthrough/join' : '#join'} demo />}
        {currentSheet === 'recovery' && <div className="form-stack">
          <p>{copy("Посилання допоможе повернути доступ до кімнати на іншому пристрої.", "Use a link to recover room access on another device.")}</p>
          <button className="button primary" type="button" disabled>{copy("Створити посилання", "Create link")}</button>
          <small className="demo-caption">{copy("Демо · відновлення поки недоступне", "Demo · recovery isn’t available")}</small>
        </div>}
        {currentSheet === 'delete' && <div className="form-stack">
          <p>{copy("Кімната, витрати й розрахунки зникнуть для всіх. Відновити їх неможливо.", "The room, expenses and balances will be deleted for everyone. This can’t be undone.")}</p>
          <button className="button danger-action" type="button"
            onClick={() => setActionNote(copy("Це демо. Кімнату не видалено.", "Demo only. The room wasn’t deleted."))}>{copy("Видалити кімнату", "Delete room")}</button>
          <small className="demo-caption">{copy("Демо · зміни не зберігаються", "Demo · changes aren’t saved")}</small>
        </div>}
        <div role="status" className="local-action-feedback">{actionNote && <p>{actionNote}</p>}</div>
      </>}
    </Sheet> : null}
  </RoomCurrencyContext.Provider>
}
