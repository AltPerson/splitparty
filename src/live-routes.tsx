import { useEffect } from 'react'
import { Outlet, Route, Routes, useLocation, useNavigate, useOutletContext, useParams } from 'react-router'
import type { AccessPurpose } from '../domain/profile-access'
import { ApiError, isId } from './api'
import { clearOtherAttempts, clearRetiredPaymentMarkers } from './expense-attempt'
import { useCopy } from './language'
import { LiveCalculations } from './live-calculations'
import { RecoveryPrompt } from './RecoveryPrompt'
import { Landing } from './room-entry'
import { CreateRoom } from './rooms/create/CreateRoom'
import { RoomCreationLimits } from './rooms/create/RoomCreationLimits'
import { useCreationLimits } from './rooms/create/use-creation-limits'
import { JoinEntry, useCodeEntry } from './rooms/join/JoinEntry'
import { LinkEntry } from './rooms/join/LinkEntry'
import { LandingRooms, useGuestRooms } from './rooms/LandingRooms'
import { isActiveOwnedRoom } from './rooms/memberships'
import { RealRoom } from './rooms/RealRoom'
import { RoomDeletion } from './rooms/RoomDeletion'
import { RouteFailure, useRateLimitDeadline } from './route-failure'
import type { LandingProblem, ReportFailure } from './route-failure'
import { RealHeader } from './ui'

type Feedback = {
  reportFailure: ReportFailure
  landingProblem?: LandingProblem
  onSessionLost: () => void
  onRecovered: (purpose: AccessPurpose, guest: string) => void
}

export function LiveRoutes({ recovering, ...feedback }: Feedback & { recovering: boolean }) {
  const { pathname } = useLocation()
  const missing = <NotFound report={feedback.reportFailure} />
  // Router matching decodes segments and tolerates trailing slashes. Live URLs do neither.
  if (pathname.includes('%') || (pathname !== '/' && pathname.endsWith('/'))) return missing

  return <Routes>
    <Route element={<LiveLayout {...feedback} landing recovering={recovering} />}>
      <Route path="/" element={<Home />} />
      <Route path="/create" caseSensitive element={<Home create />} />
      <Route path="/join" caseSensitive element={<Join />} />
      <Route path="/rooms/:roomId/settlements" caseSensitive element={<Settlements />} />
      <Route path="/recover" caseSensitive element={<PrivateEntry path="/recover" />} />
      <Route path="/connect" caseSensitive element={<PrivateEntry path="/connect" />} />
    </Route>
    <Route element={<LiveLayout {...feedback} />}>
      <Route path="/rooms/:roomId" caseSensitive element={<Room />} />
      <Route path="*" element={missing} />
    </Route>
  </Routes>
}

function NotFound({ report }: { report: ReportFailure }) {
  const copy = useCopy()
  return <RouteFailure report={report} reason={copy('Сторінку не знайдено.', 'Page not found.')} />
}

type LiveContext = Feedback & {
  rooms: ReturnType<typeof useGuestRooms>
  entry: ReturnType<typeof useCodeEntry>
}

// Session, deletion receipts and the code draft outlive individual screens.
function LiveLayout({ landing = false, recovering = false, ...feedback }: Feedback & {
  landing?: boolean
  recovering?: boolean
}) {
  const { pathname, hash } = useLocation()
  const { roomId } = useParams()
  const navigate = useNavigate()
  const copy = useCopy()
  const invalidRoom = roomId !== undefined && !isId(roomId)
  const rooms = useGuestRooms({ pathname, hasLanding: landing && !invalidRoom, recovering })
  const { session, verifiedGuest } = rooms
  const entry = useCodeEntry({ pathname, currentGuest: session.data, verifiedGuest })

  useEffect(clearRetiredPaymentMarkers, [])
  useEffect(() => {
    if (verifiedGuest !== undefined) clearOtherAttempts(verifiedGuest)
  }, [verifiedGuest])
  useEffect(() => {
    if (recovering || pathname === '/create' || (hash === '#my-rooms' && document.getElementById('my-rooms'))) return
    document.querySelector<HTMLElement>('#main h1')?.focus({ preventScroll: true })
  }, [pathname, hash, recovering])

  if (invalidRoom) return <NotFound report={feedback.reportFailure} />
  const content = <>
    <a className="skip-link" href="#main" onClick={event => {
      event.preventDefault()
      document.getElementById('main')?.focus()
    }}>{copy('До вмісту', 'Skip to content')}</a>
    {landing && <RealHeader />}
    <RoomDeletion guest={verifiedGuest ?? null} onAccepted={id => {
      if (id === roomId) void navigate('/', { replace: true })
    }}>
      <Outlet context={{ ...feedback, rooms, entry } satisfies LiveContext} />
    </RoomDeletion>
  </>
  return content
}

function Room() {
  const { roomId } = useParams()
  const { rooms, entry, reportFailure, onSessionLost } = useOutletContext<LiveContext>()
  if (!isId(roomId)) return <NotFound report={reportFailure} />
  return <RealRoom key={roomId} guest={rooms.verifiedGuest ?? null} id={roomId} sessionPending={rooms.session.isPending}
    sessionError={rooms.session.error} reportFailure={reportFailure} onSessionLost={() => {
      entry.clearCodeDraft()
      onSessionLost()
    }} />
}

function useLanding(mode: 'home' | 'create' | 'overlay') {
  const { rooms, entry, reportFailure, landingProblem } = useOutletContext<LiveContext>()
  const { hash } = useLocation()
  const { session, verifiedGuest, verifiedRooms, recovering } = rooms
  const activeOwned = verifiedRooms?.find(isActiveOwnedRoom)
  const canCreate = recovering || session.isSuccess && (!verifiedGuest || verifiedRooms !== undefined) && !activeOwned
  const checkAvailability = !recovering && (mode === 'create' || mode === 'home' && canCreate)
  const { allowance, availability, creationUnavailable } = useCreationLimits(verifiedGuest, checkAvailability)
  const background = <Landing findRoom={entry.findRoom} canCreate={canCreate}
    creationUnavailable={recovering ? undefined : creationUnavailable}
    creationLimits={!recovering && mode !== 'overlay' &&
      <RoomCreationLimits guest={verifiedGuest} allowance={allowance} availability={availability} />}
    memberships={<LandingRooms state={rooms} problem={landingProblem} focus={hash === '#my-rooms'} />} />
  return { background, rooms, entry, reportFailure, activeOwned, allowance, availability, creationUnavailable }
}

function Home({ create = false }: { create?: boolean }) {
  const { hash } = useLocation()
  const { background, rooms, reportFailure, activeOwned, allowance, availability, creationUnavailable } =
    useLanding(create ? 'create' : 'home')
  if (create) return <>
    {background}
    <CreateRoom currentGuest={rooms.verifiedGuest} activeOwned={activeOwned}
      refetchAllowance={allowance.refetch} refetchAvailability={availability.refetch}
      creationUnavailable={creationUnavailable?.description} />
  </>
  if (hash.startsWith('#return-')) {
    return <LinkEntry key={hash} returnRoomId={hash.slice('#return-'.length)} currentGuest={rooms.session.data}
      background={background} reportFailure={reportFailure} />
  }
  const id = hash.startsWith('#calculations-') && hash.slice('#calculations-'.length)
  return <>{background}{isId(id) && <PersonalHistory id={id} />}</>
}

function Join() {
  const { hash } = useLocation()
  const { background, rooms, entry, reportFailure } = useLanding('overlay')
  return <JoinEntry hash={hash} codeEntry={entry.codeEntry} currentGuest={rooms.session.data}
    background={background} reportFailure={reportFailure} />
}

function Settlements() {
  const { roomId } = useParams()
  const { background, reportFailure } = useLanding('overlay')
  if (!isId(roomId)) return <NotFound report={reportFailure} />
  return <>{background}<PersonalHistory id={roomId} /></>
}

function PersonalHistory({ id }: { id: string }) {
  const { rooms, reportFailure } = useOutletContext<LiveContext>()
  const { verifiedGuest: guest, verifiedRooms, session } = rooms
  const limitedUntil = useRateLimitDeadline(session.error)
  const navigate = useNavigate()
  if (guest) {
    const realtime = verifiedRooms?.some(room => room.id === id && room.closedAt === null) ?? false
    return <LiveCalculations key={guest + ':' + id} guest={guest} realtime={realtime}
      room={{ id }} direct={() => void navigate('/', { replace: true })} />
  }
  if (session.isPending) return null
  const error = session.error ?? new ApiError(401, 'session_required')
  return <RouteFailure report={reportFailure} reason={{ error }}
    recovery={limitedUntil !== undefined ? 'session' : undefined} retryAt={limitedUntil} />
}

function PrivateEntry({ path }: { path: string }) {
  const { hash } = useLocation()
  const { onRecovered, reportFailure } = useOutletContext<LiveContext>()
  const { background } = useLanding('overlay')
  return <>
    <div inert>{background}</div>
    <RecoveryPrompt key={path + hash} fragment={hash} path={path} onFailure={reportFailure} onSuccess={onRecovered} />
  </>
}
