import { useEffect } from 'react'
import type { ReactNode } from 'react'
import { Outlet, Route, Routes, useLocation, useNavigate, useOutletContext, useParams } from 'react-router'
import type { AccessPurpose } from '../../domain/profile-access'
import { ApiError, isId } from '../transport/api'
import { clearOtherAttempts, clearRetiredPaymentMarkers } from '../expenses/expense-attempt'
import { useCopy } from '../localization/language'
import { LiveCalculations } from '../expenses/LiveCalculations'
import { RecoveryPrompt } from '../recovery/RecoveryPrompt'
import { Landing } from '../rooms/Landing'
import { CreateRoom } from '../rooms/create/CreateRoom'
import { RoomCreationLimits } from '../rooms/create/RoomCreationLimits'
import { useCreationLimits } from '../rooms/create/use-creation-limits'
import { JoinEntry, useCodeEntry } from '../rooms/join/JoinEntry'
import { LinkEntry } from '../rooms/join/LinkEntry'
import { LandingRooms, useGuestRooms } from '../rooms/LandingRooms'
import { isActiveOwnedRoom } from '../rooms/memberships'
import { RealRoom } from '../rooms/RealRoom'
import { RoomDeletion } from '../rooms/RoomDeletion'
import { RouteFailure, useRateLimitDeadline } from '../shared/feedback/route-failure'
import type { LandingProblem, ReportFailure } from '../shared/feedback/route-failure'
import { Header } from '../shared/ui/Header'

export const privatePaths = ['/recover', '/connect'] as const

type Feedback = {
  reportFailure: ReportFailure
  landingProblem?: LandingProblem
  onSessionLost: () => void
  onRecovered: (purpose: AccessPurpose, guest: string) => void
}

export function LiveRoutes({ recovering, noticeOpen, ...feedback }: Feedback & { recovering: boolean; noticeOpen: boolean }) {
  return <Routes>
    <Route element={<LiveLayout {...feedback} landing recovering={recovering} noticeOpen={noticeOpen} />}>
      <Route path="/" element={<Home />} />
      <Route path="/create" caseSensitive element={<Home overlay="create" />} />
      <Route path="/join" caseSensitive element={<Join />} />
      <Route path="/rooms/:roomId/settlements" caseSensitive element={<Home overlay="settlements" />} />
      {privatePaths.map(path => <Route key={path} path={path} caseSensitive element={<PrivateEntry />} />)}
    </Route>
    <Route element={<LiveLayout {...feedback} />}>
      <Route path="/rooms/:roomId" caseSensitive element={<Room />} />
      <Route path="*" element={<NotFound report={feedback.reportFailure} />} />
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
  background: ReactNode
  creation: ReactNode
  roomId?: string
}

// Session, deletion receipts and the code draft outlive individual screens.
function LiveLayout({ landing = false, recovering = false, noticeOpen = false, ...feedback }: Feedback & {
  noticeOpen?: boolean
  landing?: boolean
  recovering?: boolean
}) {
  const { pathname, hash } = useLocation()
  const { roomId } = useParams()
  const navigate = useNavigate()
  const copy = useCopy()
  // Reject decoded matches and trailing slashes before any screen reads, but
  // keep the session and deletion lock mounted through replacement back to Home.
  const invalidPath = pathname.includes('%') || pathname.includes('//') ||
    (pathname !== '/' && pathname.endsWith('/')) || (roomId !== undefined && !isId(roomId))
  const hasLanding = landing && !invalidPath
  const rooms = useGuestRooms({ pathname, hasLanding, recovering })
  const { session, verifiedGuest } = rooms
  const entry = useCodeEntry({ pathname, currentGuest: session.data, verifiedGuest })

  const { background, creation } = useLanding({ rooms, entry, problem: feedback.landingProblem, hasLanding, noticeOpen })

  useEffect(clearRetiredPaymentMarkers, [])
  useEffect(() => {
    if (verifiedGuest !== undefined) clearOtherAttempts(verifiedGuest)
  }, [verifiedGuest])
  useEffect(() => {
    if (recovering || pathname === '/create' || (hash === '#my-rooms' && document.getElementById('my-rooms'))) return
    document.querySelector<HTMLElement>('#main h1')?.focus({ preventScroll: true })
  }, [pathname, hash, recovering])

  const header = <>
    <a className="skip-link" href="#main" onClick={event => {
      event.preventDefault()
      document.getElementById('main')?.focus()
    }}>{copy('До вмісту', 'Skip to content')}</a>
    {landing && <Header />}
  </>
  return <>
    {!recovering && header}
    <RoomDeletion guest={verifiedGuest ?? null} onAccepted={id => {
      if (id === roomId) void navigate('/', { replace: true })
    }}>
      {invalidPath ? <NotFound report={feedback.reportFailure} /> : <Outlet context={{
        ...feedback, rooms, entry, roomId, creation,
        background: recovering ? <div inert>{header}{background}</div> : background,
      } satisfies LiveContext} />}
    </RoomDeletion>
  </>
}

function Room() {
  const { roomId, rooms, entry, reportFailure, onSessionLost } = useOutletContext<LiveContext>()
  if (!roomId) return <NotFound report={reportFailure} />
  return <RealRoom key={roomId} guest={rooms.verifiedGuest ?? null} id={roomId} sessionPending={rooms.session.isPending}
    sessionError={rooms.session.error} reportFailure={reportFailure} onSessionLost={() => {
      entry.clearCodeDraft()
      onSessionLost()
    }} />
}

function homeOverlay(hash: string) {
  if (hash.startsWith('#return-')) return { kind: 'return', id: hash.slice('#return-'.length) } as const
  const id = hash.startsWith('#calculations-') && hash.slice('#calculations-'.length)
  if (isId(id)) return { kind: 'calculations', id } as const
}

// Keep allowance and availability observers mounted when the overlay changes.
function useLanding({ rooms, entry, problem, hasLanding, noticeOpen }: {
  rooms: LiveContext['rooms']
  entry: LiveContext['entry']
  problem?: LandingProblem
  hasLanding: boolean
  noticeOpen: boolean
}) {
  const { hash, pathname } = useLocation()
  const creating = pathname === '/create'
  const { session, verifiedGuest, verifiedRooms, recovering } = rooms
  const activeOwned = verifiedRooms?.find(isActiveOwnedRoom)
  const canCreate = recovering || session.isSuccess && (!verifiedGuest || verifiedRooms !== undefined) && !activeOwned
  const checkAvailability = !recovering && (creating || pathname === '/' && canCreate)
  const { allowance, availability, creationUnavailable } = useCreationLimits(hasLanding ? verifiedGuest : undefined, checkAvailability)
  const overlay = pathname === '/' ? homeOverlay(hash) : undefined
  const background = <Landing home={pathname === '/' && !overlay && !noticeOpen} inert={overlay?.kind === 'return'} currentGuest={session.data} findRoom={entry.findRoom} canCreate={canCreate}
    creationUnavailable={recovering ? undefined : creationUnavailable}
    creationLimits={!recovering && (creating || pathname === '/') &&
      <RoomCreationLimits guest={verifiedGuest} allowance={allowance} availability={availability} />}
    memberships={<LandingRooms state={rooms} problem={problem} focus={hash === '#my-rooms'} />} />
  const creation = <CreateRoom currentGuest={verifiedGuest} activeOwned={activeOwned}
    refetchAllowance={allowance.refetch} refetchAvailability={availability.refetch}
    creationUnavailable={creationUnavailable?.description} />
  return { background, creation }
}

// Keep the same landing instance while sheets open and close.
function Home({ overlay }: { overlay?: 'create' | 'settlements' }) {
  const { hash } = useLocation()
  const { background, rooms, reportFailure, creation, roomId } = useOutletContext<LiveContext>()
  if (overlay === 'create') return <>{background}{creation}</>
  if (overlay === 'settlements' && roomId) return <>{background}<PersonalHistory id={roomId} /></>
  const sheet = homeOverlay(hash)
  return <>
    {background}
    {sheet?.kind === 'return' && <LinkEntry key={hash} returnRoomId={sheet.id} currentGuest={rooms.session.data}
      background={null} reportFailure={reportFailure} />}
    {sheet?.kind === 'calculations' && <PersonalHistory id={sheet.id} />}
  </>
}

function Join() {
  const { hash } = useLocation()
  const { background, rooms, entry, reportFailure } = useOutletContext<LiveContext>()
  return <JoinEntry hash={hash} codeEntry={entry.codeEntry} currentGuest={rooms.session.data}
    background={background} reportFailure={reportFailure} />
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

function PrivateEntry() {
  const { pathname, hash } = useLocation()
  const { background, onRecovered, reportFailure } = useOutletContext<LiveContext>()
  return <>
    {background}
    <RecoveryPrompt key={pathname + hash} fragment={hash} path={pathname} onFailure={reportFailure} onSuccess={onRecovered} />
  </>
}
