import { clearAttempt, clearOtherAttempts, isRetiredPaymentMarker } from './expense-attempt'
import { createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { MouseEventHandler, ReactNode } from 'react'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { api, ApiError, appendInvitationPage, asOverview, formatRoomTime, invitationTokenPattern, isAmbiguousWrite, isId, roomReadRetryAt, sameRoomViewer } from './api'
import { useApiCopy, useCopy, useLanguage } from './language'
import { defaultRoomCurrency } from '../domain/room-currency'
import { RoomCurrencyContext } from './room-currency'
import type { Calculation, Invitation, InvitationPreview, ProfileInvitationPreview, ReturnTarget, JoinIdentity, ListedMembership, Membership, OfferedProfile, HistorySnapshot, RefreshOverview, RoomDetails, RoomOverview } from './api'
import { participantCount } from './demo'
import { allowanceKey, formerRoomsKey, guestSession, personalFinanceKey, queryClient, roomKey, roomsKey, retryGuestRead } from './guest-session'
import { LiveExpenses } from './live-expenses'
import { LiveCalculations } from './live-calculations'
import type { RoomCalculations } from './live-calculations'
import { Entry } from './participants'
import type { CreateRoomInput } from './participants'
import { createRoom } from './rooms/api/create-room'
import { JoinPreview, JoinPreviewLayout, JoinProfileChip, JoinRoster } from './join-preview'
import { profileInvitationPrefix } from '../domain/invitation-preview'
import type { InvitationPage } from '../domain/invitation-preview'
import { newRoomLabel } from '../domain/room-names'
import { retainedRoomProfileLimit, roomLifetimeSeconds } from '../domain/room-capacity'
import { RecoveryDialog } from './recovery'
import { AddRoomPerson, DeleteRoomDialog, LifecycleControl, RoomPeople } from './room-management'
import type { RoomAction } from './room-management'
import { InvitationContent, Landing } from './room-entry'
import { Icon, LoadingPrompt, RoomSkeleton, Sheet, useLoadingPromptDelay } from './ui'
import { RoomSyncNotice, useRoomSync } from './use-room-sync'
import { useMounted } from './use-mounted'

const roomPath = (id: string) => `/rooms/${id}`
const returnPath = (id: string) => `/#return-${id}`
const financePath = (id: string) => `/#calculations-${id}`
type Navigate = (path: string, replace?: boolean) => void
export type RouteRetry = true | 'session' | 'check-rooms' | (() => void)
export type ReportFailure = (message: string, retry?: RouteRetry, toastOnly?: 'error' | 'info', retryAt?: number) => void
export type LandingProblem = { message: string; valid: () => boolean; retry?: () => void; retryAt?: number; ownsSession?: boolean; checkedRooms?: () => void }
type JoinDraft = { credential: ReturnTarget; preview: InvitationPreview; guest: string }
const identityChanged = new ApiError(409, 'identity_changed')

function RouteFailure({ report, message, retry, toastOnly, retryAt }: { report: ReportFailure; message: string; retry?: RouteRetry; toastOnly?: 'error' | 'info'; retryAt?: number }) {
  useEffect(() => { report(message, retry, toastOnly, retryAt) }, [report, message, retry, toastOnly, retryAt])
  return null
}

const canRetryRead = (error: unknown) =>
  !(error instanceof ApiError) || error.status === 0 || error.status >= 500 || error.code === 'invalid_response'

function useRetryPending(retryAt?: number) {
  const [elapsed, setElapsed] = useState<number>()
  useEffect(() => {
    if (retryAt === undefined) return
    const timer = window.setTimeout(() => setElapsed(retryAt), Math.max(0, retryAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [retryAt])
  return retryAt !== undefined && elapsed !== retryAt
}

function useRateLimitDeadline(error: unknown) {
  return useMemo(() => error instanceof ApiError && error.status === 429
    ? error.retryAt ?? Date.now() + 60_000 : undefined, [error])
}

function QueryProblem({ error, retry, busy, announce = true, savedNotice }: {
  error: unknown; retry: MouseEventHandler<HTMLButtonElement>; busy?: boolean; announce?: boolean; savedNotice?: string
}) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const limitedUntil = useRateLimitDeadline(error)
  const waiting = useRetryPending(limitedUntil)
  return <div className="form-stack">
    {savedNotice ? <p className="field-error" role="status">{savedNotice}</p> :
      !busy && <p className="field-error" role={announce ? 'alert' : undefined}>{apiMessage(error)}</p>}
    {(limitedUntil !== undefined || canRetryRead(error)) && <button className="button soft" type="button" disabled={busy || waiting}
      aria-busy={busy || undefined} onClick={retry}>{copy("Спробувати ще раз", "Try again")}</button>}
  </div>
}

function navigateLink(navigate: Navigate): MouseEventHandler<HTMLAnchorElement> {
  return event => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    event.preventDefault()
    const { pathname, search, hash } = event.currentTarget
    const guest = queryClient.getQueryData<string | null>(guestSession.options.queryKey)
    if (guest && navigator.onLine) void guestSession.recordActivity(guest).catch(() => undefined)
    navigate(pathname + search + hash)
  }
}

const DeleteRoomContext = createContext<(id: string) => void>(() => {})
function DeleteRoomButton({ room }: { room: Membership }) {
  const copy = useCopy()
  const open = useContext(DeleteRoomContext)
  return <button className="icon-button lifecycle-trigger lifecycle-delete" type="button" title={copy("Видалити кімнату", "Delete room")}
    aria-label={copy("Видалити кімнату", "Delete room")} aria-haspopup="dialog" onClick={() => open(room.id)}><Icon name="trash" size={18} /></button>
}

function RoomParticipantIcons({ count, names }: { count: number; names?: string[] }) {
  const language = useLanguage()
  const shown = names?.length ?? Math.min(count, 3)
  const total = participantCount(count, language)
  const label = names?.length ? `${total}: ${names.join(', ')}` : total
  return <span className="membership-people" role="img" aria-label={label}>
    {Array.from({ length: shown }, (_, index) =>
      <span key={index} title={names?.[index]} aria-hidden="true"><Icon name="person" size={14} /></span>)}
    {count > shown && <span aria-hidden="true">+{count - shown}</span>}
  </span>
}

function Memberships({ rooms, focus, guest, navigate }: { rooms: ListedMembership[]; focus: boolean; guest: string; navigate: Navigate }) {
  const copy = useCopy()
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    if (focus) heading.current?.focus()
  }, [focus])
  return <section className="surface panel form-stack" aria-labelledby="my-rooms">
    <h2 id="my-rooms" tabIndex={-1} ref={heading}>{copy('Мої кімнати', 'My rooms')}</h2>
    <ul className="list roster membership-list">
      {rooms.map((room) => <li key={room.id}>
        <div className="membership-title">
          <strong><bdi>{room.name}</bdi></strong>
          <span id={`membership-status-${room.id}`} className={room.closedAt === null ? 'room-badge' : 'room-badge room-badge-closed'}>
            {room.finalized ? copy('Пораховано', 'Settled') : room.closedAt === null ? copy('Відкрита', 'Open') : copy('Закрита', 'Closed')}
          </span>
        </div>
        <RoomParticipantIcons count={room.participantCount} names={room.participantPreview} />
        <div className="membership-actions"><a className="icon-button membership-enter" onClick={navigateLink(navigate)} href={roomPath(room.id)} title={copy("Увійти до кімнати", "Enter room")}
          aria-label={copy(`Увійти до кімнати: ${room.name}`, `Enter room: ${room.name}`)} aria-describedby={`membership-status-${room.id}`}>
          <Icon name="enter" />
        </a>
          {room.isOrganizer && <DeleteRoomButton room={room} />}
          <LifecycleControl guest={guest} room={room} finished={(action, unfinished) => {
            if (action === 'leave' && unfinished) navigate(financePath(room.id))
            else heading.current?.focus({ preventScroll: true })
          }} />
        </div>
      </li>)}
    </ul>
  </section>
}

function FormerRooms({ guest, navigate }: { guest: string; navigate: Navigate }) {
  const copy = useCopy()
  type FormerRoomPage = Awaited<ReturnType<typeof api.formerRooms>>
  const query = useInfiniteQuery({
    queryKey: formerRoomsKey(guest),
    initialPageParam: null as string | null,
    getNextPageParam: (page: FormerRoomPage) => page.nextAfter ?? undefined,
    refetchOnMount: 'always', refetchOnWindowFocus: true, refetchOnReconnect: true,
    gcTime: 0,
    queryFn: ({ signal, pageParam }) => guestSession.scoped(guest, async (actor) => {
      const page = await api.formerRooms(actor, pageParam, signal)
      if (page.nextAfter && pageParam && page.nextAfter <= pageParam) throw new ApiError(200, 'invalid_response')
      return page
    }, signal),
  })
  const { hasNextPage, isFetching, isError, fetchNextPage } = query
  useEffect(() => {
    if (hasNextPage && !isFetching && !isError) void fetchNextPage()
  }, [hasNextPage, isFetching, isError, fetchNextPage])
  if (query.isError) return <QueryProblem error={query.error} retry={() => void query.refetch()} busy={query.isFetching} />
  if (query.isPending) return <p className="sr-only" role="status">{copy("Перевіряємо доступні розрахунки…", "Checking available balances…")}</p>
  const rooms = new Map(query.data.pages.flatMap((page) => page.rooms).map((room) => [room.id, room]))
  if (!rooms.size) return hasNextPage ? <p className="sr-only" role="status">{copy("Перевіряємо доступні розрахунки…", "Checking available balances…")}</p> : null
  return <section className="surface panel form-stack" aria-labelledby="former-rooms">
    <h2 id="former-rooms">{copy("Розрахунки з попередніх кімнат", "Balances from previous rooms")}</h2>
    <ul className="list roster membership-list">
      {[...rooms.values()].map(({ id, name, pending, finalized, participantCount, participantPreview, canReturn }) => <li key={id}>
        <div className="membership-title">
          <strong><bdi>{name}</bdi></strong>
          {finalized && <span className="room-badge">{copy("Пораховано", "Settled")}</span>}
          {pending && <span className="room-badge room-badge-closed">{copy("Є непораховані витрати", "Unsettled expenses")}</span>}
        </div>
        {participantCount !== undefined && <RoomParticipantIcons count={participantCount} names={participantPreview} />}
        <div className="membership-actions">
          <a className="icon-button former-room-calculations" href={financePath(id)} onClick={navigateLink(navigate)}
            title={copy("Переглянути розрахунки", "View balances")} aria-label={copy(`Переглянути розрахунки: ${name}`, `View balances: ${name}`)}><Icon name="wallet" /></a>
          {canReturn && <a className="icon-button membership-enter" href={returnPath(id)} onClick={navigateLink(navigate)}
            title={copy("Повернутися до кімнати", "Return to room")} aria-label={copy(`Повернутися до кімнати: ${name}`, `Return to room: ${name}`)} aria-haspopup="dialog">
            <Icon name="enter" />
          </a>}
        </div>
      </li>)}
    </ul>
  </section>
}
async function readMemberships(guest: string) {
  const options = membershipOptions(guest)
  // A wake request may have captured the list before the write committed.
  await queryClient.cancelQueries({ queryKey: options.queryKey, exact: true })
  return (await queryClient.fetchQuery({ ...options, staleTime: 0 })).rooms
}

const membershipOptions = (guest: string) => ({
  queryKey: roomsKey(guest),
  queryFn: ({ signal }: { signal: AbortSignal }) => guestSession.scoped(guest, (actor) => api.rooms(actor, signal), signal),
})

function useEntryReconciliation(match: (room: Membership) => boolean, navigate: Navigate, linkedRoomId?: string) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const [mustCheck, setMustCheck] = useState<{ guest: string; current: () => boolean }>()
  const [checking, setChecking] = useState<'manual' | 'automatic'>()
  const [found, setFound] = useState<{ room: Membership; current: () => boolean }>()
  const [note, setNote] = useState<{ text: string; current?: () => boolean }>()
  const [retry, setRetry] = useState<{ at: number; message: string }>()
  const checkInFlight = useRef(false)
  const mounted = useMounted()

  function routeScope() {
    const href = location.href
    return () => mounted.current && location.href === href
  }

  useEffect(() => {
    if (!retry) return
    const timeout = window.setTimeout(() => {
      setRetry(undefined)
      setNote({ text: retry.message })
    }, Math.max(0, retry.at - Date.now()))
    return () => window.clearTimeout(timeout)
  }, [retry])

  async function reconcile(guest: string, manual = false) {
    const sameRoute = routeScope()
    const sameGuest = guestSession.feedbackScope(guest)
    const current = () => sameRoute() && sameGuest()
    if (checkInFlight.current || !current()) return
    checkInFlight.current = true
    setChecking(manual ? 'manual' : 'automatic')
    setMustCheck({ guest, current })
    try {
      const membership = (await readMemberships(guest)).find(match)
      if (!current()) return
      setFound(membership && { room: membership, current })
      setMustCheck(undefined)
      setNote(membership ? undefined : { current, text: copy("Кімнати немає у твоєму списку. Можеш спробувати ще раз.", "The room isn’t in your list. You can try again.") })
    } catch {
      if (current()) setNote({ current, text: copy("Не вдалося перевірити список кімнат. Перевір його перед повторною спробою.", "Could not check your room list. Check it before trying again.") })
    } finally {
      checkInFlight.current = false
      if (mounted.current) setChecking(undefined)
    }
  }

  function limit(error: ApiError) {
    setRetry({
      at: error.retryAt ?? Date.now() + 60_000,
      message: copy('Можеш спробувати ще раз.', 'You can try again.'),
    })
    setNote({ text: apiMessage(error) })
  }

  const foundRoom = found?.current() ? found.room : undefined
  const canCheck = mustCheck?.current() && mustCheck
  return {
    reconcile,
    limit,
    routeScope,
    showExisting: (room: Membership, current: () => boolean) => setFound({ room, current }),
    props: {
      blocked: Boolean(canCheck || foundRoom || retry),
      followUp: <>
        {note && !checking && (note.current?.() ?? true) && <p role="status">{note.text}</p>}
        {foundRoom && foundRoom.id !== linkedRoomId && <a className="button soft" href={roomPath(foundRoom.id)} onClick={(event) => {
          event.preventDefault()
          if (found?.current()) navigate(roomPath(foundRoom.id), true)
        }}>{copy("Відкрити кімнату ·", "Open room ·")} {foundRoom.name}</a>}
        {canCheck && checking !== 'automatic' && <button className="button soft" type="button" disabled={Boolean(checking)}
          aria-busy={checking === 'manual' || undefined} onClick={() => { if (canCheck.current()) void reconcile(canCheck.guest, true) }}>
          {copy("Перевірити мої кімнати", "Check my rooms")}
        </button>}
      </>,
    },
  }
}

function useRoomAllowance(guest?:string|null) {
  const allowance=useQuery({
    queryKey:allowanceKey(guest??''),enabled:Boolean(guest),retry:false,refetchOnMount:'always',
    refetchOnWindowFocus:true,refetchOnReconnect:true,
    queryFn:({signal})=>guestSession.scoped(guest!,actor=>api.roomAllowance(actor,signal),signal),
  })
  const resetAt=allowance.data?.resetAt
  useEffect(()=>{
    if (!guest || !resetAt) return
    const remaining=resetAt*1000-Date.now()
    if (remaining<=0) return
    const timer=window.setTimeout(()=>{
      void queryClient.invalidateQueries({queryKey:allowanceKey(guest)})
      void queryClient.invalidateQueries({queryKey:roomsKey(guest)})
    },remaining+1000)
    return ()=>window.clearTimeout(timer)
  },[guest,resetAt])
  return allowance
}

const creationAvailabilityKey = ['room-creation-availability'] as const
function useRoomCreationAvailability(enabled: boolean) {
  const availability = useQuery({
    queryKey: creationAvailabilityKey,
    queryFn: ({ signal }) => api.roomCreationAvailability(signal),
    enabled,
    retry: false,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  })
  const resetAt = availability.data?.available === false ? availability.data.resetAt : undefined
  useEffect(() => {
    if (!enabled || resetAt === undefined) return
    const timer = window.setTimeout(() => void queryClient.invalidateQueries({ queryKey: creationAvailabilityKey }),
      Math.max(0, resetAt * 1000 - Date.now() + 1000))
    return () => window.clearTimeout(timer)
  }, [enabled, resetAt])
  return availability
}

function RoomClockTooltip({ label, content, caption, className = 'room-allowance-clock', urgent }: {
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

function RoomLimitResetTime({ resetAt }: { resetAt: number }) {
  const copy = useCopy()
  const date = new Date(resetAt * 1000)
  return <>{copy('Ліміт оновиться', 'Limit resets')} <time dateTime={date.toISOString()}>{formatRoomTime(date, copy('uk-UA', 'en-GB'))}</time></>
}

function RoomCreationLimits({ guest, allowance, availability }: {
  guest: string | null | undefined; allowance: ReturnType<typeof useRoomAllowance>
  availability: ReturnType<typeof useRoomCreationAvailability>
}) {
  const copy = useCopy()
  const [showRules, setShowRules] = useState(false)
  const personal = allowance.data
  const remaining = guest === null ? 1 : personal?.remaining
  const shared = availability.data
  const rules = [
    { title: copy('Твій ліміт', 'Your limit'), icon: 'person', tone: 'tone-lavender', remaining, limit: personal?.limit ?? 1,
      reset: guest && personal?.remaining === 0 ? personal.resetAt : undefined, clock: copy('Коли оновиться твій ліміт', 'When your limit resets'),
      detail: copy('Одна кімната на 24 години від створення. Видалення не скорочує цей строк.',
        'You can create one room every 24 hours. Deleting it does not shorten the wait.') },
    { title: copy('Нових кімнат сьогодні', 'New rooms today'), icon: 'people', tone: 'tone-sage', remaining: shared?.remaining, limit: shared?.limit,
      reset: shared?.remaining === 0 ? shared.resetAt : undefined, clock: copy('Коли оновиться ліміт для всіх', 'When the shared limit resets'),
      detail: copy('Спільний ліміт створення кімнат для всіх організаторів. Щодня о 00:00 UTC весь ліміт відновлюється для всіх одночасно. Час оновлення показано в часовому поясі твого пристрою.',
        'All organizers share this room creation limit. It resets every day at midnight UTC. The reset time is shown in your local time zone.') },
  ] as const
  const countsId = useId()
  return <div className="room-allowance">
    <div className="room-destination creation-limit-row">
      <span className="item-icon tone-peach"><Icon name="calendar" /></span>
      <div className="expense-limit-summary">
        <button className="creation-limit-trigger" type="button" aria-haspopup="dialog" aria-describedby={countsId}
          onClick={() => setShowRules(true)}>{copy('Ліміти створення:', 'Creation limits:')}</button>
        <span className="creation-limit-counts" id={countsId}>
          {rules.map(rule => rule.remaining !== undefined && rule.limit !== undefined && <span className={`expense-limit-chip ${rule.tone}`} key={rule.icon} title={rule.reset ? undefined : rule.title}>
            {rule.reset ? <RoomClockTooltip label={rule.clock} content={<>{rule.title} · <RoomLimitResetTime resetAt={rule.reset} /></>} /> : <>
              <Icon name={rule.icon} size={15} />
              <span><span className="sr-only">{rule.title}: </span><b>{rule.remaining}</b><small>/{rule.limit}</small></span>
            </>}
          </span>)}
        </span>
      </div>
    </div>
    {showRules && <Sheet title={copy('Ліміти створення', 'Creation limits')} variant="compact" blurBackdrop onClose={() => setShowRules(false)}>
      {() => <div className="form-stack">
        <dl className="expense-limit-rules">{rules.map(rule => <div key={rule.icon}>
          <dt><span className={`expense-limit-chip ${rule.tone}`}><Icon name={rule.icon} size={15} /></span>
            <span>{rule.title}</span>
            {rule.remaining !== undefined && rule.limit !== undefined &&
              <span className={`expense-rule-count ${rule.tone}`}>{copy(`Вільно ${rule.remaining} із ${rule.limit}`, `${rule.remaining} of ${rule.limit} available`)}</span>}</dt>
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

function isActiveOwnedRoom(room: Membership) {
  return room.isOrganizer && room.closedAt === null
}

function invalidateAfterCreation(guest: string) {
  void queryClient.invalidateQueries({ queryKey: roomsKey(guest) })
  void queryClient.invalidateQueries({ queryKey: allowanceKey(guest) })
  void queryClient.invalidateQueries({ queryKey: creationAvailabilityKey })
}

function CreateRoom({ navigate, currentGuest, activeOwned, allowance, availability, creationUnavailable }: {
  navigate: Navigate; currentGuest: string | null | undefined
  activeOwned?: ListedMembership; allowance: ReturnType<typeof useRoomAllowance>
  availability: ReturnType<typeof useRoomCreationAvailability>; creationUnavailable?: string
}) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const refetchAllowance = allowance.refetch
  useEffect(() => {
    if (currentGuest) void refetchAllowance()
  }, [currentGuest, refetchAllowance])
  const reconciliation = useEntryReconciliation(isActiveOwnedRoom, navigate, activeOwned?.id)
  // Binding a new session must not render before the parent observes its guest ID.
  const previousActor = useRef<string | null>(null)
  const lost = previousActor.current !== null && currentGuest !== undefined && previousActor.current !== currentGuest

  async function handleCreate(input: CreateRoomInput) {
    const sameRoute = reconciliation.routeScope()
    let current = sameRoute
    let actor: string
    try {
      actor = previousActor.current ?? await guestSession.ensure()
      const sameGuest = guestSession.feedbackScope(actor)
      current = () => sameRoute() && sameGuest()
      if (!current()) return
      previousActor.current = actor

      const active = (await readMemberships(actor)).find(isActiveOwnedRoom)
      if (!current()) return
      if (active) {
        reconciliation.showExisting(active, current)
        return apiMessage(new ApiError(409, 'active_room_exists'))
      }
    } catch (error) {
      if (!current()) return
      if (error instanceof ApiError && error.status === 429) reconciliation.limit(error)
      return apiMessage(error)
    }

    try {
      const { room } = await guestSession.scoped(actor, guest => createRoom(guest, input))
      invalidateAfterCreation(actor)
      if (current()) navigate(roomPath(room.id), true)
    } catch (error) {
      if (!current()) return
      if (error instanceof ApiError) {
        if (error.code === 'room_creation_budget') void availability.refetch()
        if (error.code === 'room_day_used') {
          void allowance.refetch()
          void queryClient.invalidateQueries({ queryKey: roomsKey(actor) })
        }
        if (error.code === 'active_room_exists' || isAmbiguousWrite(error)) {
          await reconciliation.reconcile(actor)
        }
      }
      if (current()) return apiMessage(error)
    }
  }

  let followUp = reconciliation.props.followUp
  if (lost) followUp = <p role="status">{apiMessage(identityChanged)}</p>
  else if (!activeOwned && creationUnavailable) followUp = <p role="status">{creationUnavailable}</p>

  return <Entry join={false} parseRoomName={newRoomLabel} onCreate={handleCreate} onClose={() => navigate('/', true)}
    blocked={lost || Boolean(activeOwned) || reconciliation.props.blocked || Boolean(creationUnavailable)}
    followUp={followUp}
    intro={activeOwned && <p>{copy('У тебе вже є відкрита кімната.', 'You already have an open room.')}
      {' '}<a href={roomPath(activeOwned.id)} onClick={event => {
        event.preventDefault()
        navigate(roomPath(activeOwned.id), true)
      }}>{copy('Відкрити кімнату ·', 'Open room ·')} {activeOwned.name}</a></p>} />
}

function JoinRoom({ draft, navigate, background, reportFailure }: {
  draft: JoinDraft; navigate: Navigate; background: ReactNode; reportFailure: ReportFailure
}) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const { credential, guest } = draft
  const [preview, setPreview] = useState(draft.preview)
  const [available, setAvailable] = useState(true)
  const [choice, setChoice] = useState('')
  const [offered, setOffered] = useState<OfferedProfile>()
  const [message, setMessage] = useState<ReactNode>('')
  const [readError, setReadError] = useState<unknown>()
  const [retryAt, setRetryAt] = useState(0)
  const [reading, setReading] = useState<InvitationPage['group'] | 'refresh'>()
  const [writing, setWriting] = useState(false)
  const pending = useRef<AbortController | null>(null)
  const mutation = useRef<AbortController | null>(null)
  const reconciliation = useEntryReconciliation((room) => room.id === preview.room.id, navigate)
  useEffect(() => () => { pending.current?.abort(); mutation.current?.abort() }, [])
  useEffect(() => {
    if (!retryAt) return
    const timer = window.setTimeout(() => setRetryAt(0), Math.max(0, retryAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [retryAt])

  function clearRoster() {
    setAvailable(false)
    setChoice((previous) => previous === 'new' ? previous : '')
    setOffered(undefined)
    setPreview((current) => ({ ...current, claimedDisplayNames: [], unclaimedParticipants: [] }))
  }

  async function read(group?: InvitationPage['group']) {
    if (pending.current || retryAt > Date.now()) return
    const request = new AbortController()
    pending.current = request
    const signal = request.signal
    setReading(group ?? 'refresh')
    setReadError(undefined)
    const first = async () => {
      const fresh = await guestSession.scoped(guest, (actor) => api.preview(actor, credential, signal), signal)
      if (fresh.room.id !== draft.preview.room.id) throw new ApiError(200, 'invalid_response')
      setPreview(fresh)
      setAvailable(true)
    }
    try {
      if (!group || 'roomId' in credential) await first()
      else {
        const offset = group === 'claimed' ? preview.claimedDisplayNames.length : preview.unclaimedParticipants.length
        const { room, participantCount, claimedCount, rosterVersion } = preview
        try {
          const page = await guestSession.scoped(guest, (actor) => api.previewPage(actor, credential,
            { group, offset, participantCount, claimedCount, rosterVersion }, room, signal), signal)
          setPreview(appendInvitationPage(preview, page))
        } catch (error) {
          if (!(error instanceof ApiError) || error.code !== 'preview_changed') throw error
          clearRoster()
          setMessage(copy("Список людей змінився. Перевір свій вибір.", "The participant list has changed. Check your selection."))
          await first()
        }
      }
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof ApiError && ['invitation_not_found', 'profile_invitation_required'].includes(error.code)) {
        reportFailure(apiMessage(error))
        return
      }
      if (error instanceof ApiError && (error.status === 404 || error.status === 401 || error.code === 'identity_changed')) clearRoster()
      if (error instanceof ApiError && error.status === 429) setRetryAt(error.retryAt ?? Date.now() + 60_000)
      setReadError(error)
    } finally {
      pending.current = null
      if (!signal.aborted) setReading(undefined)
    }
  }

  async function join(identity: JoinIdentity | 'restore') {
    if (mutation.current || pending.current || !available || reconciliation.props.blocked || retryAt > Date.now()) return
    const operation = new AbortController()
    mutation.current = operation
    setWriting(true)
    setMessage('')
    setOffered(undefined)
    const sameRoute = reconciliation.routeScope()
    const sameGuest = guestSession.feedbackScope(guest)
    const current = () => sameRoute() && sameGuest() && !operation.signal.aborted
    try {
      const result = await guestSession.scoped(guest, (actor) => identity === 'restore' && preview.returning && preview.rosterVersion !== undefined
        ? api.restoreMembership(actor, credential, preview.returning.membershipVersion, preview.rosterVersion)
        : identity === 'restore' || 'roomId' in credential ? Promise.reject(new ApiError(409, 'membership_changed')) : api.join(actor, credential, identity), operation.signal)
      if (result.roomId !== preview.room.id) throw new ApiError(200, 'invalid_response')
      void queryClient.invalidateQueries({ queryKey: roomsKey(guest) })
      void queryClient.invalidateQueries({ queryKey: formerRoomsKey(guest) })
      if (identity === 'restore') queryClient.removeQueries({ queryKey: roomKey(guest, result.roomId) })
      if (current()) navigate(roomPath(result.roomId), true)
    } catch (error) {
      if (!current()) return
      setMessage(apiMessage(error))
      if (error instanceof ApiError) {
        if (error.code === 'already_joined' || isAmbiguousWrite(error)) await reconciliation.reconcile(guest)
        if (error.code === 'profile_unavailable' || error.code === 'preview_changed') {
          clearRoster()
          setMessage(error.code === 'profile_unavailable' ? copy("Цей профіль уже зайнято. Перевір доступні профілі.", "This profile is already taken. Check the available profiles.") :
            copy("Список людей змінився. Перевір свій вибір.", "The participant list has changed. Check your selection."))
          await read()
        }
        if (['membership_changed', 'roster_full', 'profile_creation_finalized', 'invitation_or_profile_not_found'].includes(error.code)) await read()
        if (error.status === 404) clearRoster()
        if (error.status === 429) reconciliation.limit(error)
        if (error.code === 'name_taken') {
          const conflicting = error.nameConflict
          if (conflicting?.claimed) setMessage(<>{copy("У кімнаті вже є", "The room already has")} <bdi>{conflicting.displayName}</bdi>{copy(". Додай прізвище або нікнейм, щоб вас можна було розрізнити.", ". Add a surname or nickname to tell you apart.")}</>)
          else if (conflicting) {
            setMessage(<>{copy("Профіль «", "The profile “")}<bdi>{conflicting.displayName}</bdi>{copy("» уже створено й він вільний. Якщо це ти, вибери його й підтвердь приєднання.", "” is available. If it’s yours, choose it and confirm.")}</>)
            setOffered(conflicting)
          } else setMessage(copy("Таке ім’я вже є в кімнаті. Додай прізвище або нікнейм.", "This name is already in the room. Add a surname or nickname."))
        }
      }
    } finally {
      mutation.current = null
      if (!operation.signal.aborted) setWriting(false)
    }
  }

  const retryable = !available && readError instanceof ApiError &&
    (readError.status === 0 || readError.status === 429 || readError.status >= 500 || readError.code === 'invalid_response')
  const feedback = <>
      {message && <p className="field-error" role="alert">{message}</p>}
      {readError != null && <p className="field-error" role="alert">{apiMessage(readError)}</p>}
      {(retryable || !available && reading === 'refresh' && !writing) && <button type="button" className="button soft"
        disabled={Boolean(reading || retryAt)} aria-busy={reading === 'refresh' || undefined}
        onClick={() => void read()}>{copy("Оновити запрошення", "Refresh invitation")}</button>}
      {reconciliation.props.followUp}
    </>
  const { returning } = preview
  if (returning) {
    if (!returning.allowed) return <><div inert>{background}</div>
      <RouteFailure report={reportFailure} message={apiMessage(new ApiError(404, 'room_not_found'))} toastOnly="info" />
    </>
    return <>
      {background}
      <Sheet title={copy("Повернутися до кімнати", "Return to room")} blurBackdrop onClose={() => navigate('/', true)} closingDisabled={writing}>
        {(close) => <div className="form-stack">
          <div className="return-room-summary">
            <div className="membership-title">
              <h3><bdi>{preview.room.name}</bdi></h3>
              {returning.finalized !== undefined && <span className="room-badge">{returning.finalized ? copy("Пораховано", "Settled") : copy("Відкрита", "Open")}</span>}
            </div>
            {returning.participantCount !== undefined && <RoomParticipantIcons count={returning.participantCount} names={returning.participantPreview} />}
          </div>
          {feedback}
          <button type="button" className="button primary" onClick={() => void join('restore')}
            disabled={!available || writing || Boolean(reading || retryAt) || reconciliation.props.blocked}
            aria-busy={writing || undefined}><span>{copy("Повернутися як", "Return as")} <bdi>{returning.displayName}</bdi></span></button>
          <button type="button" className="button quiet" onClick={close} disabled={writing}>{copy("Скасувати", "Cancel")}</button>
        </div>}
      </Sheet>
    </>
  }
  return <>
    {background}
    <Sheet title={copy("Приєднатися до кімнати", "Join a room")} blurBackdrop onClose={() => navigate('/', true)} closingDisabled={writing}>
      {(cancel) => <JoinPreview preview={preview} available={available} choice={choice}
        choose={(value) => { setChoice(value); setMessage('') }} offered={offered}
        blocked={writing || reconciliation.props.blocked || Boolean(retryAt)} loading={reading} submitting={writing}
        loadMore={(group) => void read(group)} join={join} feedback={feedback} cancel={cancel} />}
    </Sheet>
  </>
}
async function openInvitation(credential: ReturnTarget, signal: AbortSignal) {
  const guest = await guestSession.ensure()
  signal.throwIfAborted()
  return guestSession.scoped(guest, async (actor) => {
    const preview = await api.preview(actor, credential, signal)
    const member = preview.returning ? false : preview.activeMember ??
      (await api.rooms(actor, signal)).rooms.some(({ id }) => id === preview.room.id)
    return { draft: { credential, preview, guest }, member }
  }, signal)
}

function LinkEntry({ token, returnRoomId, navigate, currentGuest, background, reportFailure }: {
  token?: string; returnRoomId?: string; navigate: Navigate; currentGuest: string | null | undefined; background: ReactNode; reportFailure: ReportFailure
}) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const [draft, setDraft] = useState<JoinDraft>()
  const [error, setError] = useState<unknown>()
  const limitedUntil = useRateLimitDeadline(error)
  const valid = returnRoomId !== undefined ? isId(returnRoomId) : invitationTokenPattern.test(token ?? '')
  useEffect(() => {
    if (!valid) return
    const request = new AbortController()
    // Let a discarded setup finish cleanup before it can start shared guest initialization.
    void Promise.resolve().then(() => {
      request.signal.throwIfAborted()
      return openInvitation(returnRoomId === undefined ? { token: token ?? '' } : { roomId: returnRoomId }, request.signal)
    }).then(({ draft, member }) => {
      if (request.signal.aborted) return
      if (member) navigate(roomPath(draft.preview.room.id), true)
      else setDraft(draft)
    }).catch((failure) => {
      if (!request.signal.aborted) setError(failure)
    })
    return () => request.abort()
  }, [navigate, token, returnRoomId, valid])
  const lost = Boolean(draft && currentGuest !== undefined && draft.guest !== currentGuest)
  const showLoadingPrompt = useLoadingPromptDelay(valid && !draft && !error)
  useEffect(() => {
    if (!lost) return
    setDraft(undefined)
    setError(identityChanged)
  }, [lost])

  if (draft && !lost) return <JoinRoom draft={draft} navigate={navigate} background={background} reportFailure={reportFailure} />
  if (!valid || error || lost) {
    const sessionFailed = queryClient.getQueryState(guestSession.options.queryKey)?.error === error
    const retry = sessionFailed ? 'session' : true
    return <>
      {background}
      <RouteFailure report={reportFailure} message={!valid ? copy("Відкрий повне запрошення або введи код кімнати на головній.", "Open the full invitation or enter the room code on the homepage.") :
        apiMessage(lost ? identityChanged : error)} retry={valid && !lost && (limitedUntil !== undefined || canRetryRead(error)) ? retry : undefined}
        retryAt={limitedUntil} />
    </>
  }
  return <>
    <div inert>{background}</div>
    {showLoadingPrompt
      ? <LoadingPrompt title={returnRoomId ? copy("Повернення до кімнати", "Returning to room") : copy("Запрошення до кімнати", "Room invitation")} status={copy("Шукаємо кімнату…", "Looking for the room…")} icon={returnRoomId ? "enter" : "link"} cancel={() => navigate('/', true)} />
      : <p className="sr-only" role="status">{copy("Шукаємо кімнату…", "Looking for the room…")}</p>}
  </>
}

function ProfileInvitationEntry({ token, navigate, currentGuest, background, reportFailure }: {
  token: string; navigate: Navigate; currentGuest: string | null | undefined; background: ReactNode; reportFailure: ReportFailure
}) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const [draft, setDraft] = useState<{ guest: string; preview: ProfileInvitationPreview }>()
  const [error, setError] = useState<unknown>()
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const reconciliation = useEntryReconciliation((room) =>
    room.id === draft?.preview.room.id && room.participantId === draft.preview.profile.id, navigate)

  useEffect(() => {
    if (!invitationTokenPattern.test(token)) return
    const request = new AbortController()
    const { signal } = request
    void Promise.resolve().then(async () => {
      signal.throwIfAborted()
      const guest = await guestSession.ensure()
      const preview = await guestSession.scoped(guest, (actor) => api.previewProfileInvitation(actor, token, signal), signal)
      if (!signal.aborted) setDraft({ guest, preview })
    }).catch((failure) => { if (!signal.aborted) setError(failure) })
    return () => request.abort()
  }, [token])

  async function join() {
    if (!draft || submitting.current || reconciliation.props.blocked) return
    const { guest, preview } = draft
    const sameRoute = reconciliation.routeScope()
    const sameGuest = guestSession.feedbackScope(guest)
    submitting.current = true
    setBusy(true)
    setError(undefined)
    try {
      const result = await guestSession.scoped(guest, (actor) => api.redeemProfileInvitation(actor, token))
      if (result.roomId !== preview.room.id || result.participantId !== preview.profile.id) throw new ApiError(200, 'invalid_response')
      void queryClient.invalidateQueries({ queryKey: roomsKey(guest) })
      if (sameRoute() && sameGuest()) navigate(roomPath(result.roomId), true)
    } catch (failure) {
      if (!sameRoute() || !sameGuest()) return
      if (isAmbiguousWrite(failure)) {
        await reconciliation.reconcile(guest)
      } else setError(failure)
    } finally {
      submitting.current = false
      if (sameRoute()) setBusy(false)
    }
  }

  const lost = Boolean(draft && currentGuest !== undefined && draft.guest !== currentGuest)
  const valid = invitationTokenPattern.test(token)
  const unavailable = error instanceof ApiError && error.code === 'invitation_not_found'
  if (!valid || lost || unavailable || !draft && error) return <>
    {background}
    <RouteFailure report={reportFailure} message={apiMessage(lost ? identityChanged : error ?? new ApiError(404, 'invitation_not_found'))}
      retry={valid && !lost && canRetryRead(error) ? true : undefined} />
  </>
  if (!draft) return <><div inert>{background}</div><p role="status">{copy("Відкриваємо запрошення…", "Opening invitation…")}</p></>

  return <>
    {background}
    <Sheet title={copy("Приєднатися до кімнати", "Join a room")} blurBackdrop closingDisabled={busy} onClose={() => navigate('/', true)}>
      {(close) => <JoinPreviewLayout room={{ name: draft.preview.room.name, finalized: draft.preview.finalized }}>
        <JoinRoster count={draft.preview.claimedCount}>
          <ul className="join-names" role="list">
            {draft.preview.claimedDisplayNames.map(displayName => <JoinProfileChip key={displayName} displayName={displayName} />)}
          </ul>
        </JoinRoster>
        <div className="surface panel form-stack">
          {error != null && <p className="field-error" role="alert">{apiMessage(error)}</p>}
          {reconciliation.props.followUp}
          <button className="button primary" type="button" disabled={busy || reconciliation.props.blocked}
            aria-busy={busy || undefined} onClick={() => void join()}>
            <span>{copy("Приєднатися як", "Join as")} <bdi>{draft.preview.profile.displayName}</bdi></span>
          </button>
          <button className="button quiet" type="button" disabled={busy} onClick={close}>{copy("Скасувати", "Cancel")}</button>
        </div>
      </JoinPreviewLayout>}
    </Sheet>
  </>
}

function RoomInvitation({ guest, id }: { guest: string; id: string }) {
  const copy = useCopy()
  const [invitation, setInvitation] = useState<Invitation>()
  const [error, setError] = useState<unknown>()
  const [attempt, setAttempt] = useState(0)
  const [retrying, setRetrying] = useState(false)
  useEffect(() => {
    let pending: AbortController | undefined
    function load() {
      if (pending || document.visibilityState === 'hidden') return
      const request = new AbortController()
      pending = request
      setInvitation(undefined)
      void guestSession.scoped(guest, (actor) => api.invitation(actor, id, request.signal), request.signal)
        .then((result) => { if (!request.signal.aborted) { setInvitation(result); setError(undefined) } })
        .catch((failure) => { if (!request.signal.aborted) setError(failure) })
        .finally(() => {
          if (pending === request) pending = undefined
          if (!request.signal.aborted) setRetrying(false)
        })
    }
    function visibility() {
      if (document.visibilityState === 'hidden') {
        pending?.abort()
        pending = undefined
        setInvitation(undefined)
      } else load()
    }
    load()
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('focus', load)
    window.addEventListener('online', load)
    return () => {
      pending?.abort()
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('focus', load)
      window.removeEventListener('online', load)
    }
  }, [attempt, guest, id])
  if (error != null) return <QueryProblem error={error} busy={retrying}
    retry={() => { setRetrying(true); setAttempt((value) => value + 1) }} />
  return invitation ? <InvitationContent guest={guest} code={invitation.joinCode} href={invitation.invitationUrl} /> :
    <p role="status">{copy("Завантажуємо запрошення…", "Loading invitation…")}</p>
}

type RoomDialog = 'invite' | 'people'
type RoomNameDraft = { previous: string; value: string; actorVersion: number; nameRevision: number }

function roomNameDraft(room: Membership): RoomNameDraft | undefined {
  if (room.membershipVersion !== undefined && room.nameRevision !== undefined) return {
    previous: room.name, value: room.name, actorVersion: room.membershipVersion, nameRevision: room.nameRevision,
  }
}

function RoomExpiryBadge({ expiresAt }: { expiresAt: number }) {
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
  const expiration = new Date(expiresAt)
  return <RoomClockTooltip label={copy('Час дії кімнати', 'Room expiry')} className="room-expiry-badge" urgent={urgent} caption={label}
    content={<>{copy('Кімната доступна до', 'Room available until')} <time dateTime={expiration.toISOString()}>{formatRoomTime(expiration, copy('uk-UA', 'en-GB'))}</time>
      <span className="room-expiry-remaining">{remaining > 0 ? copy(`Залишилось ${label}`, `${label} left`) : label}</span>
    </>} />
}

function RoomShell({ guest, data, refresh, showHistory, refreshHistory, personal, roomReadVersion, readError, historyError, fetching, transfer, setTransfer, onSessionLost, qrVisible, onQrVisible, navigate, sync, leaveControl }: {
  guest: string; data: RoomOverview; refresh: RefreshOverview; readError: unknown; historyError: unknown; fetching: boolean; personal: RoomCalculations
  showHistory: (open: boolean) => void; refreshHistory: () => Promise<HistorySnapshot>
  roomReadVersion: () => number
  transfer: boolean; setTransfer: (open: boolean) => void; onSessionLost: () => void
  qrVisible: boolean; onQrVisible: (visible: boolean) => void
  navigate: Navigate
  leaveControl: ReactNode
  sync: ReturnType<typeof useRoomSync>
}) {
  const { apiMessage } = useApiCopy()
  const copy = useCopy()
  const { room, participants } = data
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => { heading.current?.focus({ preventScroll: true }) }, [])
  const titleButton = useRef<HTMLButtonElement>(null)
  const renameLock = useRef(false)
  const [rename, setRename] = useState<RoomNameDraft>()
  const restoreTitleFocus = useRef(false)
  useLayoutEffect(() => {
    if (rename || !restoreTitleFocus.current) return
    restoreTitleFocus.current = false
    if (document.activeElement === document.body) {
      (titleButton.current ?? heading.current)?.focus({ preventScroll: true })
    }
  }, [rename])
  const [renaming, setRenaming] = useState(false)
  const [renameError, setRenameError] = useState('')
  const [renameRefreshVersion, setRenameRefreshVersion] = useState<number>()
  const profileAccessButton = useRef<HTMLButtonElement>(null)
  const [dialog, setDialog] = useState<RoomDialog | null>(null)
  const [pendingRoomAction, setPendingRoomAction] = useState<RoomAction>()
  const dialogBusy = Boolean(pendingRoomAction)
  const [peopleStatus, setPeopleStatus] = useState<'loading' | 'retrying' | 'error' | 'ready'>('loading')
  const readingPeople = useRef(false)
  const active = room.closedAt === null
  const canRename = active && room.nameRevision !== undefined && room.membershipVersion !== undefined
  const settled = data.finalizedCount > 0 && (data.expenseLoadError ? data.hasPending === false : data.pending.length === 0)
  const canInvite = active && !readError && data.finalizedCount === 0
  const canAddProfile = canInvite && participants.length < retainedRoomProfileLimit
  const expiresAt = (room.createdAt + roomLifetimeSeconds) * 1000
  const activeCount = participants.filter(({ membershipState }) => membershipState !== 'left' && membershipState !== 'kicked').length
  const renameRefreshPending = renameRefreshVersion !== undefined && renameRefreshVersion === roomReadVersion()

  async function refreshPeople(retry = false) {
    if (readingPeople.current) return
    readingPeople.current = true
    setPeopleStatus(retry ? 'retrying' : 'loading')
    try { await refresh(); setPeopleStatus('ready') }
    catch { setPeopleStatus('error') }
    finally { readingPeople.current = false }
  }

  async function refreshAfterWrite() {
    void queryClient.invalidateQueries({ queryKey: roomsKey(guest) })
    return refresh()
  }

  async function retryRoomRead(retryControl: HTMLButtonElement) {
    const restoreFocus = renameRefreshPending && document.activeElement === retryControl
    try { await refresh() }
    catch { return }
    if (restoreFocus) {
      requestAnimationFrame(() => {
        if (document.activeElement === retryControl || document.activeElement === document.body) {
          (titleButton.current ?? heading.current)?.focus({ preventScroll: true })
        }
      })
    }
  }

  function closeRename(restoreFocus: boolean) {
    restoreTitleFocus.current = restoreFocus
    setRename(undefined)
  }

  async function saveName(restoreFocus: boolean) {
    if (!rename || renameLock.current || !active) return
    if (rename.value === rename.previous) { closeRename(restoreFocus); return }
    const name = newRoomLabel(rename.value)
    if (!name) { setRenameError(copy("Введи назву кімнати до 80 символів.", "Enter a room name of up to 80 characters.")); return }
    if (name === rename.previous) { closeRename(restoreFocus); return }
    renameLock.current = true
    setRenaming(true)
    setRenameError('')
    try {
      await guestSession.scoped(guest, (actor) => api.renameRoom(actor, room.id, name, rename.actorVersion, rename.nameRevision))
      const versionAtReceipt = roomReadVersion()
      // Refetch supersedes the in-flight room read. Only a fresh room snapshot supplies the title.
      try { await refreshAfterWrite() }
      catch { setRenameRefreshVersion(versionAtReceipt) }
      closeRename(restoreFocus)
    } catch (failure) {
      if (isAmbiguousWrite(failure) || failure instanceof ApiError &&
        ['room_name_changed', 'membership_changed', 'room_closed', 'room_not_found'].includes(failure.code)) {
        const latest = await refreshAfterWrite().catch(() => undefined)
        if (latest && (latest.room.closedAt !== null || latest.room.membershipVersion !== rename.actorVersion ||
          isAmbiguousWrite(failure) && latest.room.name === name)) { closeRename(restoreFocus); return }
        if (latest) setRename(roomNameDraft(latest.room))
      }
      setRenameError(apiMessage(failure))
    } finally {
      renameLock.current = false
      setRenaming(false)
    }
  }

  return <RoomCurrencyContext.Provider value={room.currency ?? defaultRoomCurrency}>
    <RealHeader room actions={<div className="live-room-top-actions">
      <a className="icon-button" onClick={navigateLink(navigate)} href="/#my-rooms" aria-label={copy('До моїх кімнат', 'Back to my rooms')} title={copy('До моїх кімнат', 'Back to my rooms')}><Icon name="back" /></a>
      <button ref={profileAccessButton} className="icon-button profile-access-trigger" type="button"
        aria-label={copy("Доступ до профілю", "Profile access")} title={copy("Доступ до профілю", "Profile access")} aria-haspopup="dialog"
        onClick={() => { setDialog(null); setTransfer(true) }}>
        <Icon name="devices" size={20} />
      </button>
      {room.isOrganizer && <DeleteRoomButton room={room} />}
      {leaveControl}
    </div>} />
    <main className="workspace workspace-room workspace-live-room" id="main" tabIndex={-1}>
      <div className="room-header live-room-heading">
        <div className="room-heading">
          <div className="live-room-title">
            <h1 ref={heading} tabIndex={-1}>
              {canRename ? rename ? <input className="room-name-input" aria-label={copy("Назва кімнати", "Room name")} value={rename.value}
                maxLength={80} readOnly={renaming} aria-busy={renaming || undefined} aria-invalid={Boolean(renameError)}
                autoFocus
                onChange={(event) => { setRename({ ...rename, value: event.target.value }); setRenameError('') }}
                onBlur={() => void saveName(false)} onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return
                  if (event.key === 'Escape' && !renameLock.current) { setRenameError(''); closeRename(true) }
                  if (event.key === 'Enter') { event.preventDefault(); void saveName(true) }
                }} /> : <button ref={titleButton} className="room-name-trigger" type="button" title={copy("Перейменувати кімнату", "Rename room")}
                onClick={() => { setRenameError(''); setRename(roomNameDraft(room)) }}><bdi>{room.name}</bdi></button> : <bdi>{room.name}</bdi>}
            </h1>
            <div className="live-room-badges">
              <span className={active ? 'room-badge' : 'room-badge room-badge-closed'}>{settled ? copy('Пораховано', 'Settled') : active ? copy('Відкрита', 'Open') : copy('Закрита', 'Closed')}</span>
              <RoomExpiryBadge expiresAt={expiresAt} />
            </div>
          </div>
          {renameError && <p className="field-error" role="alert">{renameError}</p>}
        </div>
        <span className="illustration gathering-art" aria-hidden="true" />
      </div>
      <div className="room-join-actions" role="group" aria-label={copy("Учасники кімнати", "Room participants")}>
        <button className="button live-room-people" type="button"
          aria-label={copy(
            `Люди, ${participantCount(activeCount)}. Зайнято профілів: ${participants.length} з ${retainedRoomProfileLimit}`,
            `People, ${participantCount(activeCount, 'en')}. Profiles used: ${participants.length} of ${retainedRoomProfileLimit}`,
          )}
          aria-haspopup="dialog" onClick={(event) => {
            event.currentTarget.focus()
            setDialog('people')
            void refreshPeople()
          }}>
          <Icon name="people" size={19} /> {copy('Люди', 'People')} · <span>{participants.length}/{retainedRoomProfileLimit}</span>
        </button>
        {canInvite && <button className="button room-invite-action" type="button" aria-haspopup="dialog"
          aria-label={copy('Запросити друзів', 'Invite friends')}
          onClick={(event) => { event.currentTarget.focus(); setDialog('invite') }}>
          <Icon name="link" size={18} /> {copy('Запросити', 'Invite')}
        </button>}
      </div>
      {canInvite && !canAddProfile && <p role="status" className="muted">{copy("Усі місця зайняті. Вільні профілі та профілі колишніх учасників теж враховуються.", "All slots are full, including free profiles and profiles of former participants.")}</p>}
      {renameRefreshPending && <QueryProblem error={readError} busy={fetching} retry={(event) => void retryRoomRead(event.currentTarget)}
        savedNotice={renameRefreshPending ? copy("Назву збережено. Не вдалося оновити кімнату.", "Room name saved. Could not refresh the room.") : undefined} />}
      <RoomSyncNotice {...sync} />
      <LiveExpenses guest={guest} data={data} roomError={readError ?? data.expenseLoadError} roomRetryShown={renameRefreshPending} historyError={historyError} fetching={fetching} refreshRoom={refresh} showHistory={showHistory} refreshHistory={refreshHistory} personal={personal} refreshOnWake={!(transfer && qrVisible)} />
      {dialog === 'people' && <Sheet title={copy("Люди", "People")} closingDisabled={dialogBusy} onClose={() => setDialog(null)}>
        {() => <div className="form-stack">
          {active && !data.finalizedCount && <AddRoomPerson guest={guest} data={data} refresh={refreshAfterWrite}
            available={canAddProfile && peopleStatus === 'ready'} onBusy={setPendingRoomAction} />}
          <RoomPeople data={data} guest={guest} refresh={refreshAfterWrite} finalized={data.finalizedCount > 0} />
          {peopleStatus === 'loading' && <p role="status">{copy("Оновлюємо список…", "Refreshing the list…")}</p>}
          {(peopleStatus === 'error' || peopleStatus === 'retrying') && <>
            {peopleStatus === 'error' && <p role="alert">{copy("Не вдалося оновити список людей.", "Could not refresh the participant list.")}</p>}
            <button className="button soft" type="button" disabled={peopleStatus === 'retrying'}
              aria-busy={peopleStatus === 'retrying' || undefined} onClick={() => void refreshPeople(true)}>{copy("Оновити список", "Refresh list")}</button>
          </>}
        </div>}
      </Sheet>}
      {dialog === 'invite' && canInvite && <Sheet title={copy("Запросити друзів", "Invite friends")} onClose={() => setDialog(null)}>
        {() => <RoomInvitation guest={guest} id={room.id} />}
      </Sheet>}
      {transfer && <RecoveryDialog guest={guest} onClose={() => { setTransfer(false); profileAccessButton.current?.focus() }} onSessionLost={onSessionLost}
        qrVisible={qrVisible} onQrVisible={onQrVisible} />}
    </main>
  </RoomCurrencyContext.Provider>
}

function RealHeader({ room = false, actions }: { room?: boolean; actions?: ReactNode }) {
  return <header className={`topbar${room ? ' room-topbar' : ''}`}>
    <div className="topbar-inner">
      <a href="/" className="brand"><img src="/brand/splitparty-mark.svg" alt="" width="32" height="32" /> <span>SplitParty</span></a>
      {actions}
    </div>
  </header>
}

function olderRoomSnapshot(incoming: RoomOverview, current?: RoomOverview) {
  if (!current) return false
  if (incoming.syncRevision !== undefined && current.syncRevision !== undefined && incoming.syncRevision < current.syncRevision) return true
  if ((incoming.room.membershipVersion ?? 0) < (current.room.membershipVersion ?? 0) ||
      (incoming.room.nameRevision ?? 0) < (current.room.nameRevision ?? 0) ||
      (incoming.room.rosterVersion ?? 0) < (current.room.rosterVersion ?? 0) ||
      incoming.finalizedCount < current.finalizedCount ||
      (current.room.closedAt !== null && incoming.room.closedAt === null)) return true
  const revisions = new Map(current.pending.map(expense => [expense.id, expense.revision]))
  return incoming.pending.some(expense => (revisions.get(expense.id) ?? 0) > expense.revision)
}

function RealRoom({ id, guest, sessionPending, sessionError, onSessionLost, reportFailure, navigate }: {
  id: string; guest: string | null; sessionPending: boolean; sessionError: unknown
  onSessionLost: () => void; reportFailure: ReportFailure; navigate: Navigate
}) {
  const copy = useCopy()
  const { apiMessage } = useApiCopy()
  const mounted = useMounted()
  const [leavingGuest, setLeavingGuest] = useState<string>()
  // A live membership update can remove the room shell before the leave response arrives.
  function beginLeave(actor: string, departing: Membership) {
    const sameGuest = guestSession.feedbackScope(actor)
    const href = window.location.href
    setLeavingGuest(actor)
    return (unfinished?: boolean) => {
      if (!mounted.current) return
      setLeavingGuest(undefined)
      const current = queryClient.getQueryData<RoomDetails>(roomKey(actor, id))
      if (current && !sameRoomViewer(departing, current.room)) return
      if (unfinished !== undefined && sameGuest() && window.location.href === href) {
        navigate(unfinished ? financePath(id) : '/', true)
      }
    }
  }
  const [transferGuest, setTransferGuest] = useState<string>()
  const transfer = guest !== null && transferGuest === guest
  const [qrVisible, setQrVisible] = useState(false)
  const refreshOnWake = !(transfer && qrVisible)
  const canRefreshOnWake = () => refreshOnWake && guest !== null && roomReadRetryAt(guest, id) === undefined
  // Local cache patches do not count as a successful server read for rename recovery.
  const successfulRoomReads = useRef(0)
  const historyFailure = useRef<unknown>(undefined)
  const visibleHistory = useRef<string | undefined>(undefined)
  const visiblePersonal = useRef<{ scope: string }>(undefined)
  const personalActivity = useRef<() => boolean>(undefined)
  const historyRequests = useRef(0)
  const nextReceipt = useRef<Parameters<RefreshOverview>[0]>(undefined)
  const singleAttemptRead = useRef(false)
  const historyScope = (actor: string, value: RoomOverview) =>
    JSON.stringify([actor, value.room.id, value.room.participantId, value.room.membershipVersion, value.room.isOrganizer])
  const query = useQuery({
    queryKey: roomKey(guest ?? '', id),
    enabled: guest !== null && !sessionPending,
    retry: (attempt, error) => !singleAttemptRead.current && retryGuestRead(attempt, error),
    refetchOnWindowFocus: canRefreshOnWake,
    refetchOnReconnect: canRefreshOnWake,
    queryFn: async ({ signal }) => {
      const currentGuest = guestSession.feedbackScope(guest)
      const data = await guestSession.scoped(guest ?? '', async (actor) => {
        const prefix = roomKey(actor, id)
        const previous = queryClient.getQueryData<RoomOverview>(prefix)
        const viewerScope = previous && historyScope(actor, previous)
        const needsPersonal = viewerScope !== undefined && visiblePersonal.current?.scope === viewerScope
        const needsHistory = historyRequests.current > 0 || (viewerScope !== undefined && visibleHistory.current === viewerScope)
        let activity = Boolean(needsPersonal && personalActivity.current?.())
        personalActivity.current = undefined
        const read = async (): Promise<RoomOverview> => {
          const explicit = activity
          activity = false
          if (needsPersonal || !needsHistory) {
            const cached = needsPersonal ? queryClient.getQueryData<Calculation>(personalFinanceKey(actor, id)) : undefined
            return api.roomOverview(actor, id, signal, previous, needsPersonal, explicit, cached)
          }
          const prior = queryClient.getQueryData<RoomOverview>(prefix)
          const cached = prior?.history
          const history = await api.roomHistory(actor, id, cached && sameRoomViewer(cached.details.room, prior.room) ? cached : undefined, signal).catch(error => {
              if (!signal.aborted) historyFailure.current = error
              throw error
            })
          return { ...asOverview(history), history }
        }
        const supplied = nextReceipt.current
        const canUseReceipt = !needsHistory && !needsPersonal && supplied && previous === supplied.previous &&
          queryClient.getQueryState(prefix)?.dataUpdateCount === supplied.readCount &&
          sameRoomViewer(supplied.snapshot.room, previous.room)
        let data: RoomOverview = await (canUseReceipt ? Promise.resolve(supplied.snapshot) : read()).catch(async failure => {
          // Keep an accessible room usable if only its financial read is unavailable.
          if (previous || signal.aborted || !(failure instanceof ApiError) ||
              !(canRetryRead(failure) || failure.code === 'financial_client_update_required' || failure.code === 'invalid_financial_protocol')) throw failure
          const details = await api.room(actor, id, signal, true)
          if (details.finalizedCount === undefined) throw failure
          return { ...details, pending: [], finalizedCount: details.finalizedCount, expenseLoadError: failure }
        })
        let known = queryClient.getQueryData<RoomOverview>(prefix)
        if (previous !== known || olderRoomSnapshot(data, known)) {
          // A delayed snapshot must not roll back an observed revision. Reconcile once.
          const observed = known
          data = await read()
          known = queryClient.getQueryData<RoomOverview>(prefix)
          if (known !== observed || olderRoomSnapshot(data, known)) throw new ApiError(409, 'membership_changed')
        }
        signal.throwIfAborted()
        if (known && !sameRoomViewer(known.room, data.room)) {
          const filter = { queryKey: prefix, predicate: (entry: { queryKey: readonly unknown[] }) => entry.queryKey.length > prefix.length }
          await queryClient.cancelQueries(filter)
          if (!signal.aborted) queryClient.removeQueries(filter)
        }
        if (!data.history && known?.history && sameRoomViewer(data.room, known.history.details.room)) {
          // Retain the validated immutable pair for re-opening. Its own count stays attached to it.
          return { ...data, history: known.history }
        }
        return data
      }, signal)
      signal.throwIfAborted()
      if (guest && data.personal && currentGuest()) {
        // The live panel renders the combined snapshot. Other authorized reads
        // can reuse its sealed pairs as a hint, even after the panel closes.
        queryClient.setQueryData(personalFinanceKey(guest, id), data.personal)
      }
      successfulRoomReads.current++
      return data
    },
  })
  const loading = sessionPending || (guest !== null && (query.isPending || (!query.isFetchedAfterMount && query.isFetching)))
  const limitedUntil = useRateLimitDeadline(guest ? query.error : sessionError)
  const showLoadingPrompt = useLoadingPromptDelay(loading)
  const fatal = query.error instanceof ApiError && ([401, 403, 404].includes(query.error.status) || query.error.code === 'identity_changed')
  // Block all denials, but only an application-confirmed loss of access invalidates a pending save.
  const lostAccess = query.error instanceof ApiError && (
    (query.error.status === 404 && query.error.code === 'room_not_found') ||
    (query.error.status === 401 && query.error.code === 'session_required') ||
    query.error.code === 'identity_changed')
  const sync = useRoomSync(guest, id, Boolean(guest && query.data && !fatal && !sessionPending && refreshOnWake))
  const expiresAt = query.data ? query.data.room.createdAt + roomLifetimeSeconds : undefined
  useEffect(() => {
    if (!guest || expiresAt === undefined) return
    const timer = window.setTimeout(() => {
      void queryClient.invalidateQueries({ queryKey: roomKey(guest, id), exact: true })
    }, Math.max(0, expiresAt * 1000 - Date.now() + 1000))
    return () => window.clearTimeout(timer)
  }, [guest, id, expiresAt])
  useEffect(() => {
    if (!guest || !fatal) return
    if (lostAccess) clearAttempt(guest, id)
    const prefix = roomKey(guest, id)
    const filter = { queryKey: prefix, predicate: (entry: { queryKey: readonly unknown[] }) => entry.queryKey.length > prefix.length }
    void queryClient.cancelQueries(filter)
    queryClient.removeQueries(filter)
    queryClient.setQueryData<RoomDetails | null>(prefix, null)
    void queryClient.invalidateQueries({ queryKey: roomsKey(guest) })
    void queryClient.invalidateQueries({ queryKey: formerRoomsKey(guest) })
  }, [guest, id, fatal, lostAccess])
  if (guest && leavingGuest === guest && (fatal || !query.data)) {
    return <><RealHeader room /><RoomSkeleton /><p className="sr-only" role="status">{copy("Виходимо з кімнати…", "Leaving the room…")}</p></>
  }
  if (loading) return <>
    <div inert={showLoadingPrompt}><RealHeader room /><RoomSkeleton /></div>
    {showLoadingPrompt
      ? <LoadingPrompt title={copy("Відкриваємо кімнату", "Opening room")} status={sessionPending ? copy("Перевіряємо сесію…", "Checking your session…") : copy("Завантажуємо кімнату…", "Loading room…")}
        icon="lock" cancel={() => navigate('/', true)} />
      : <p className="sr-only" role="status">{copy("Відкриваємо кімнату…", "Opening room…")}</p>}
  </>
  if (!guest || !query.data || fatal) {
    const error = guest ? query.error : sessionError ?? new ApiError(401, 'session_required')
    const retry = limitedUntil === undefined && !canRetryRead(error) ? undefined : !guest ? 'session' : () => {
      void queryClient.resetQueries({ queryKey: roomKey(guest, id), exact: true })
    }
    return <RouteFailure report={reportFailure} message={apiMessage(error)} retry={retry} retryAt={limitedUntil}
      toastOnly={error instanceof ApiError && error.code === 'room_not_found' ? 'error' : undefined} />
  }
  return <RoomShell key={historyScope(guest, query.data)} guest={guest} data={query.data} readError={query.error === historyFailure.current ? undefined : query.error} historyError={query.error} fetching={query.isFetching} transfer={transfer}
    sync={sync}
    leaveControl={<LifecycleControl guest={guest} room={query.data.room} beginLeave={() => beginLeave(guest, query.data.room)} />}
    navigate={navigate}
    personal={{
      data: query.data.personal,
      busy: query.isFetching,
      error: query.error,
      show: open => {
        const panel = { scope: historyScope(guest, query.data) }
        visiblePersonal.current = open ? panel : undefined
        if (!open) return
        const sameGuest = guestSession.feedbackScope(guest)
        const href = window.location.href
        const currentPanel = () => mounted.current && window.location.href === href && visiblePersonal.current === panel && sameGuest()
        const onlineAtOpen = navigator.onLine
        const activity = () => onlineAtOpen && navigator.onLine && currentPanel()
        personalActivity.current = activity
        const result = query.refetch({ cancelRefetch: false })
        // A joined or paused query may never invoke the query function here.
        if (personalActivity.current === activity) personalActivity.current = undefined
        void result.then(outcome => {
          if (currentPanel() && outcome.isSuccess &&
              historyScope(guest, outcome.data) === panel.scope && !outcome.data.personal) {
            // A read begun before the panel opened may need one passive follow-up.
            void query.refetch({ cancelRefetch: false })
          }
        })
      },
    }}
    showHistory={open => {
      visibleHistory.current = open ? historyScope(guest, query.data) : undefined
      if (open) void query.refetch()
    }}
    refreshHistory={async () => {
      historyRequests.current++
      const result = await query.refetch({ throwOnError: true }).finally(() => { historyRequests.current-- })
      const history = result.data?.history
      if (!history || !sameRoomViewer(history.details.room, query.data.room)) throw new ApiError(409, 'membership_changed')
      return history
    }}
    roomReadVersion={() => successfulRoomReads.current}
    setTransfer={(open) => setTransferGuest(open ? guest : undefined)}
    onSessionLost={onSessionLost} qrVisible={qrVisible} onQrVisible={setQrVisible} refresh={async (provided, options) => {
    nextReceipt.current = provided
    if (options) singleAttemptRead.current = true
    const result = await query.refetch({ throwOnError: true }).finally(() => {
      if (options) singleAttemptRead.current = false
      if (nextReceipt.current === provided) nextReceipt.current = undefined
    })
    if (!result.data) throw new ApiError(200, 'invalid_response')
    return result.data
  }} />
}

export function RealApp({ pathname, hash, navigate, recovering = false, onSessionLost, reportFailure, landingProblem }: {
  pathname: string; hash: string; navigate: Navigate; recovering?: boolean
  onSessionLost: () => void
  reportFailure: ReportFailure
  landingProblem?: LandingProblem
}) {
  const { apiMessage, roomCreationBudgetMessage } = useApiCopy()
  const copy = useCopy()
  useEffect(()=>{
    try {
      for (let index=sessionStorage.length-1;index>=0;index--) {
        const key=sessionStorage.key(index)
        if (key && isRetiredPaymentMarker(key)) sessionStorage.removeItem(key)
      }
    } catch { /* A previous tab's storage may be unavailable. */ }
  },[])
  const waitingToRetry = useRetryPending(landingProblem?.retryAt)
  const refreshSessionOnWake = ({ state }: { state: { data: unknown; error: unknown } }) =>
    !(state.error instanceof ApiError && state.error.status === 429) && (!pathname.startsWith('/rooms/') || !state.data)
  const session = useQuery({ ...guestSession.options,
    enabled: !recovering,
    refetchOnWindowFocus: refreshSessionOnWake,
    refetchOnReconnect: refreshSessionOnWake,
  })
  const limitedSessionUntil = useRateLimitDeadline(session.error)
  const [codeDraft, setCodeDraft] = useState<JoinDraft>()
  const [codeSessionLost, setCodeSessionLost] = useState(false)
  const guest = !recovering && session.isSuccess ? session.data : null
  useEffect(() => {
    if (session.isSuccess && !recovering) clearOtherAttempts(session.data)
  }, [session.isSuccess, session.data, recovering])
  const [deletion, setDeletion] = useState<{ guest: string; id: string }>()
  const match = pathname.match(/^\/rooms\/([^/]+)(\/settlements)?$/)
  const id = match?.[1]
  const overlayId = pathname === '/' && hash.startsWith('#calculations-') ? hash.slice('#calculations-'.length) :
    match?.[2] ? id : undefined
  const returnRoomId = pathname === '/' && hash.startsWith('#return-') ? hash.slice('#return-'.length) : undefined
  const personalRoom = isId(overlayId)
  const creatingRoom = pathname === '/create'
  const hasLanding = pathname === '/' || pathname === '/join' || creatingRoom || personalRoom
  const memberships = useQuery({
    ...membershipOptions(guest ?? ''),
    enabled: hasLanding && Boolean(guest) && !recovering,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  })
  const roomsVerified = memberships.isSuccess && memberships.isFetchedAfterMount
  const roomView = isId(id)
  const staleCodeDraft = Boolean(codeDraft && session.data !== undefined && codeDraft.guest !== session.data)

  useEffect(() => { if (pathname !== '/' && pathname !== '/join') setCodeDraft(undefined) }, [pathname])

  useEffect(() => {
    if (!staleCodeDraft) return
    setCodeDraft(undefined)
    setCodeSessionLost(true)
  }, [staleCodeDraft])

  useEffect(() => {
    if (recovering || creatingRoom || hash === '#my-rooms' && document.getElementById('my-rooms')) return
    document.querySelector<HTMLElement>('#main h1')?.focus({ preventScroll: true })
  }, [pathname, hash, recovering, creatingRoom])

  async function checkLandingRooms(problem: LandingProblem) {
    if (!problem.valid()) return
    try {
      const result = await session.refetch({ throwOnError: true })
      if (result.data && problem.valid()) await queryClient.fetchQuery(membershipOptions(result.data))
      problem.checkedRooms?.()
    } catch { /* The landing query displays the failed read and keeps recovery available. */ }
  }

  const allowanceActor = !recovering && session.isSuccess ? session.data : undefined
  const allowance=useRoomAllowance(hasLanding?allowanceActor:undefined)
  const activeOwned = roomsVerified ? memberships.data.rooms.find(isActiveOwnedRoom) : undefined
  const canCreate = recovering || session.isSuccess && (!guest || roomsVerified) && !activeOwned
  const availability = useRoomCreationAvailability(!recovering && (creatingRoom || pathname === '/' && canCreate))
  const creationUnavailable = allowance.data?.remaining === 0
    ? { label: copy('Твій ліміт вичерпано', 'Your limit has been reached'), description: apiMessage(new ApiError(429, 'room_day_used', allowance.data.resetAt * 1000)) }
    : availability.data?.available === false
      ? { label: copy('Спільний ліміт вичерпано', 'The shared limit has been reached'), description: roomCreationBudgetMessage(availability.data.resetAt * 1000) }
      : undefined
  const landing = <Landing navigate={navigate}
      canCreate={canCreate} creationUnavailable={recovering ? undefined : creationUnavailable}
      creationLimits={!recovering && (pathname === '/' || creatingRoom) &&
        <RoomCreationLimits guest={allowanceActor} allowance={allowance} availability={availability} />}
      memberships={hasLanding ? <>
        {landingProblem && <section className="surface panel form-stack" aria-label={copy("Стан відкриття сторінки", "Page status")}>
          <p className="field-error">{landingProblem.message}</p>
          {landingProblem.retry && <button className="button soft" type="button" onClick={landingProblem.retry}
            disabled={waitingToRetry}>{copy("Спробувати ще раз", "Try again")}</button>}
          {landingProblem.checkedRooms && <button className="button soft" type="button" disabled={session.isFetching || memberships.isFetching}
            aria-busy={session.isFetching || memberships.isFetching || undefined}
            onClick={() => void checkLandingRooms(landingProblem)}>{copy("Перевірити мої кімнати", "Check my rooms")}</button>}
        </section>}
        {guest ? memberships.isError ?
          <QueryProblem error={memberships.error} busy={memberships.isFetching} announce={!landingProblem} retry={() => void memberships.refetch()} /> :
          !roomsVerified ? <p className="rooms-loading" role="status"><span className="spinner" aria-hidden="true" />{copy("Шукаємо мої кімнати…", "Looking for my rooms…")}</p> :
            memberships.data.rooms.length ? <Memberships rooms={memberships.data.rooms} focus={hash === '#my-rooms'} guest={guest} navigate={navigate} /> : null :
          !recovering && !landingProblem?.ownsSession && session.isError
            ? <QueryProblem error={session.error} busy={session.isFetching} announce={!landingProblem} retry={() => void session.refetch()} /> : null}
        {guest && !recovering && <FormerRooms guest={guest} navigate={navigate} />}
      </> : undefined}
    findRoom={async (code, signal) => {
      try {
        const { draft, member } = await openInvitation({ code }, signal)
        signal.throwIfAborted()
        if (member) return { href: roomPath(draft.preview.room.id) }
        setCodeSessionLost(false)
        setCodeDraft(draft)
        return { href: '/join' }
      } catch (error) {
        return {
          apiError: error,
          retryAt: error instanceof ApiError && error.status === 429 ? error.retryAt ?? Date.now() + 60_000 : undefined,
        }
      }
    }} />
  let screen: ReactNode
  if (returnRoomId !== undefined) {
    screen = <LinkEntry key={hash} returnRoomId={returnRoomId} navigate={navigate} currentGuest={session.data}
      background={landing} reportFailure={reportFailure} />
  } else if (personalRoom) {
    screen = <>{landing}{guest ? <LiveCalculations key={`${guest}:${overlayId}`} guest={guest}
      realtime={roomsVerified && memberships.data.rooms.some(room => room.id === overlayId && room.closedAt === null)}
      room={{ id: overlayId }} direct={() => navigate('/', true)} /> : !session.isPending && !recovering &&
      <RouteFailure report={reportFailure} message={apiMessage(session.error ?? new ApiError(401, 'session_required'))}
        retry={limitedSessionUntil !== undefined ? 'session' : undefined} retryAt={limitedSessionUntil} />}</>
  } else if (pathname === '/' || creatingRoom) {
    screen = <>{landing}{creatingRoom && <CreateRoom navigate={navigate} currentGuest={allowanceActor} activeOwned={activeOwned}
      allowance={allowance} availability={availability} creationUnavailable={creationUnavailable?.description} />}</>
  } else if (pathname === '/join') {
    screen = hash.startsWith('#' + profileInvitationPrefix)
      ? <ProfileInvitationEntry key={hash} token={hash.slice(1 + profileInvitationPrefix.length)} navigate={navigate}
        currentGuest={session.data} background={landing} reportFailure={reportFailure} />
      : hash ? <LinkEntry key={hash} token={hash.slice(1)} navigate={navigate} currentGuest={session.data}
        background={landing} reportFailure={reportFailure} /> :
      !staleCodeDraft && !codeSessionLost && codeDraft && guest === codeDraft.guest
        ? <JoinRoom key={codeDraft.preview.room.id} draft={codeDraft} navigate={navigate} background={landing} reportFailure={reportFailure} />
        : <RouteFailure report={reportFailure}
          message={staleCodeDraft || codeSessionLost ? apiMessage(identityChanged) : copy("Відкрий запрошення або введи код кімнати на головній.", "Open an invitation or enter the room code on the homepage.")} />
  } else if (!isId(id)) {
    screen = <RouteFailure report={reportFailure} message={copy("Сторінку не знайдено.", "Page not found.")} />
  } else {
    screen = <RealRoom key={id} guest={guest} id={id} sessionPending={session.isPending} sessionError={session.error}
      reportFailure={reportFailure} navigate={navigate} onSessionLost={() => {
      setCodeDraft(undefined)
      onSessionLost()
    }} />
  }

  return <>
    <a className="skip-link" href="#main" onClick={(event) => { event.preventDefault(); document.getElementById('main')?.focus() }}>{copy('До вмісту', 'Skip to content')}</a>
    {(!roomView || personalRoom) && <RealHeader />}
    <DeleteRoomContext.Provider value={id => { if (guest) setDeletion({ guest, id }) }}>{screen}</DeleteRoomContext.Provider>
    {deletion && deletion.guest === guest && <DeleteRoomDialog key={guest + deletion.id} guest={guest} id={deletion.id}
      onClose={() => setDeletion(undefined)} onAccepted={() => {
        if (id === deletion.id) navigate('/', true)
      }} />}
  </>
}
