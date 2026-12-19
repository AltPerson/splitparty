import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { retainedRoomProfileLimit, roomLifetimeSeconds } from '../../domain/room-capacity'
import { defaultRoomCurrency } from '../../domain/room-currency'
import { ApiError, sameRoomViewer } from '../api'
import type { Membership, HistorySnapshot, RefreshOverview, RoomDetails, RoomOverview } from '../api'
import { clearAttempt } from '../expense-attempt'
import { formerRoomsKey, guestSession, queryClient, roomKey, roomsKey } from '../guest-session'
import { useApiCopy, useCopy } from '../language'
import type { RoomCalculations } from '../live-calculations'
import { LiveExpenses } from '../live-expenses'
import { participantCount } from '../participant-count'
import { RecoveryDialog } from '../recovery'
import { RoomCurrencyContext } from '../room-currency'
import { canRetryRead, QueryProblem, RouteFailure, useRateLimitDeadline } from '../route-failure'
import type { ReportFailure } from '../route-failure'
import { Icon, LoadingPrompt, RealHeader, RoomSkeleton, Sheet, useLoadingPromptDelay } from '../ui'
import { useMounted } from '../use-mounted'
import { RoomSyncNotice, useRoomSync } from '../use-room-sync'
import { AddRoomPerson } from './FreeProfiles'
import type { RoomAction } from './FreeProfiles'
import { MembershipControl } from './MembershipControl'
import { financePath, navigateLink } from './navigation'
import type { Navigate } from './navigation'
import { roomChildQueries } from './overview/load-room-overview'
import { useRoomOverview } from './overview/use-room-overview'
import { RoomExpiryBadge } from './RoomClock'
import { DeleteRoomButton } from './RoomDeletion'
import { RoomInvitation } from './RoomInvitation'
import { RoomPeople } from './RoomPeople'
import { useRoomName } from './use-room-name'

export function RealRoom({ id, guest, sessionPending, sessionError, onSessionLost, reportFailure, navigate }: {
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
  const overview = useRoomOverview({ guest, roomId: id, sessionPending, refreshOnWake })
  const { query } = overview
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
    const filter = roomChildQueries(prefix)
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
  return <RoomShell key={overview.scope} guest={guest} data={query.data}
    readError={overview.readError} historyError={query.error} fetching={query.isFetching}
    sync={sync} refresh={overview.refresh} roomReadVersion={overview.roomReadVersion}
    leaveControl={<MembershipControl guest={guest} room={query.data.room} beginLeave={() => beginLeave(guest, query.data.room)} />}
    navigate={navigate}
    personal={{ data: query.data.personal, busy: query.isFetching, error: query.error, show: overview.showPersonal }}
    showHistory={overview.showHistory} refreshHistory={overview.refreshHistory}
    transfer={transfer} setTransfer={open => setTransferGuest(open ? guest : undefined)}
    onSessionLost={onSessionLost} qrVisible={qrVisible} onQrVisible={setQrVisible}
  />
}

type RoomDialog = 'invite' | 'people'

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
  const copy = useCopy()
  const { room, participants } = data
  const roomName = useRoomName({ guest, room, refresh, refreshAfterWrite, roomReadVersion })
  const profileAccessButton = useRef<HTMLButtonElement>(null)
  const [dialog, setDialog] = useState<RoomDialog | null>(null)
  const [pendingRoomAction, setPendingRoomAction] = useState<RoomAction>()
  const dialogBusy = Boolean(pendingRoomAction)
  const [peopleStatus, setPeopleStatus] = useState<'loading' | 'retrying' | 'error' | 'ready'>('loading')
  const readingPeople = useRef(false)
  const active = room.closedAt === null
  const settled = data.finalizedCount > 0 && (data.expenseLoadError ? data.hasPending === false : data.pending.length === 0)
  const canInvite = active && !readError && data.finalizedCount === 0
  const canAddProfile = canInvite && participants.length < retainedRoomProfileLimit
  const expiresAt = (room.createdAt + roomLifetimeSeconds) * 1000
  const activeCount = participants.filter(({ membershipState }) => membershipState !== 'left' && membershipState !== 'kicked').length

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

  return <RoomCurrencyContext.Provider value={room.currency ?? defaultRoomCurrency}>
    <RealHeader room actions={<div className="live-room-top-actions">
      <a className="icon-button" onClick={navigateLink(navigate)} href="/#my-rooms" aria-label={copy('До моїх кімнат', 'Back to my rooms')} title={copy('До моїх кімнат', 'Back to my rooms')}><Icon name="back" /></a>
      <button ref={profileAccessButton} className="icon-button profile-access-trigger" type="button"
        aria-label={copy("Доступ до профілю", "Profile access")} title={copy("Доступ до профілю", "Profile access")} aria-haspopup="dialog"
        onClick={() => { setDialog(null); setTransfer(true) }}>
        <Icon name="devices" size={20} />
      </button>
      <DeleteRoomButton room={room} />
      {leaveControl}
    </div>} />
    <main className="workspace workspace-room workspace-live-room" id="main" tabIndex={-1}>
      <div className="room-header live-room-heading">
        <div className="room-heading">
          <div className="live-room-title">
            {roomName.heading}
            <div className="live-room-badges">
              <span className={active ? 'room-badge' : 'room-badge room-badge-closed'}>{settled ? copy('Пораховано', 'Settled') : active ? copy('Відкрита', 'Open') : copy('Закрита', 'Closed')}</span>
              <RoomExpiryBadge expiresAt={expiresAt} />
            </div>
          </div>
          {roomName.error && <p className="field-error" role="alert">{roomName.error}</p>}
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
      {roomName.refreshPending && <QueryProblem error={readError} busy={fetching} retry={event => void roomName.retryRead(event.currentTarget)}
        savedNotice={copy("Назву збережено. Не вдалося оновити кімнату.", "Room name saved. Could not refresh the room.")} />}
      <RoomSyncNotice {...sync} />
      <LiveExpenses guest={guest} data={data} roomError={readError ?? data.expenseLoadError} roomRetryShown={roomName.refreshPending} historyError={historyError} fetching={fetching} refreshRoom={refresh} showHistory={showHistory} refreshHistory={refreshHistory} personal={personal} refreshOnWake={!(transfer && qrVisible)} />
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
        {() => <RoomInvitation guest={guest} roomId={room.id} />}
      </Sheet>}
      {transfer && <RecoveryDialog guest={guest} onClose={() => { setTransfer(false); profileAccessButton.current?.focus() }} onSessionLost={onSessionLost}
        qrVisible={qrVisible} onQrVisible={onQrVisible} />}
    </main>
  </RoomCurrencyContext.Provider>
}
