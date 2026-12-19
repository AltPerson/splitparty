import { clearOtherAttempts, clearRetiredPaymentMarkers } from './expense-attempt'
import { useEffect } from 'react'
import type { ReactNode } from 'react'
import { ApiError, isId } from './api'
import { useCopy } from './language'
import { LiveCalculations } from './live-calculations'
import { CreateRoom } from './rooms/create/CreateRoom'
import { RoomCreationLimits } from './rooms/create/RoomCreationLimits'
import { useCreationLimits } from './rooms/create/use-creation-limits'
import { LinkEntry } from './rooms/join/LinkEntry'
import { JoinEntry, useCodeEntry } from './rooms/join/JoinEntry'
import { isActiveOwnedRoom } from './rooms/memberships'
import type { Navigate } from './rooms/navigation'
import { RouteFailure, useRateLimitDeadline } from './route-failure'
import type { LandingProblem, ReportFailure } from './route-failure'
import { RoomDeletion } from './rooms/RoomDeletion'
import { Landing } from './room-entry'
import { RealHeader } from './ui'
import { LandingRooms, useGuestRooms } from './rooms/LandingRooms'
import { RealRoom } from './rooms/RealRoom'

export function RealApp({ pathname, hash, navigate, recovering = false, onSessionLost, reportFailure, landingProblem }: {
  pathname: string; hash: string; navigate: Navigate; recovering?: boolean
  onSessionLost: () => void
  reportFailure: ReportFailure
  landingProblem?: LandingProblem
}) {
  const copy = useCopy()
  useEffect(clearRetiredPaymentMarkers, [])

  const match = pathname.match(/^\/rooms\/([^/]+)(\/settlements)?$/)
  const id = match?.[1]
  const overlayId = pathname === '/' && hash.startsWith('#calculations-') ? hash.slice('#calculations-'.length) :
    match?.[2] ? id : undefined
  const returnRoomId = pathname === '/' && hash.startsWith('#return-') ? hash.slice('#return-'.length) : undefined
  const roomView = isId(id)
  const personalRoom = isId(overlayId)
  const creatingRoom = pathname === '/create'
  const hasLanding = pathname === '/' || pathname === '/join' || creatingRoom || personalRoom
  const guestRooms = useGuestRooms({ pathname, hasLanding, recovering })
  const { session, verifiedGuest, verifiedRooms } = guestRooms
  const guest = verifiedGuest ?? null
  const limitedSessionUntil = useRateLimitDeadline(session.error)

  useEffect(() => {
    if (verifiedGuest !== undefined) clearOtherAttempts(verifiedGuest)
  }, [verifiedGuest])

  const { findRoom, codeEntry, clearCodeDraft } = useCodeEntry({ pathname, currentGuest: session.data, verifiedGuest })

  useEffect(() => {
    if (recovering || creatingRoom || hash === '#my-rooms' && document.getElementById('my-rooms')) return
    document.querySelector<HTMLElement>('#main h1')?.focus({ preventScroll: true })
  }, [pathname, hash, recovering, creatingRoom])

  const activeOwned = verifiedRooms?.find(isActiveOwnedRoom)
  const canCreate = recovering || session.isSuccess && (!guest || verifiedRooms !== undefined) && !activeOwned
  const checkAvailability = !recovering && (creatingRoom || pathname === '/' && canCreate)
  const { allowance, availability, creationUnavailable } = useCreationLimits(
    hasLanding ? verifiedGuest : undefined, checkAvailability,
  )
  const landing = <Landing navigate={navigate}
    canCreate={canCreate} creationUnavailable={recovering ? undefined : creationUnavailable}
    creationLimits={!recovering && (pathname === '/' || creatingRoom) &&
      <RoomCreationLimits guest={verifiedGuest} allowance={allowance} availability={availability} />}
    memberships={hasLanding && <LandingRooms state={guestRooms} problem={landingProblem}
      navigate={navigate} focus={hash === '#my-rooms'} />}
    findRoom={findRoom} />
  let screen: ReactNode
  if (returnRoomId !== undefined) {
    screen = <LinkEntry key={hash} returnRoomId={returnRoomId} navigate={navigate} currentGuest={session.data}
      background={landing} reportFailure={reportFailure} />
  } else if (personalRoom) {
    let overlay: ReactNode
    if (guest) {
      const realtime = verifiedRooms?.some(room => room.id === overlayId && room.closedAt === null) ?? false
      overlay = <LiveCalculations key={`${guest}:${overlayId}`} guest={guest} realtime={realtime}
        room={{ id: overlayId }} direct={() => navigate('/', true)} />
    } else if (!session.isPending && !recovering) {
      const error = session.error ?? new ApiError(401, 'session_required')
      overlay = <RouteFailure report={reportFailure} reason={{ error }}
        recovery={limitedSessionUntil !== undefined ? 'session' : undefined} retryAt={limitedSessionUntil} />
    }
    screen = <>{landing}{overlay}</>
  } else if (pathname === '/' || creatingRoom) {
    screen = <>
      {landing}
      {creatingRoom && <CreateRoom navigate={navigate} currentGuest={verifiedGuest} activeOwned={activeOwned}
        refetchAllowance={allowance.refetch} refetchAvailability={availability.refetch}
        creationUnavailable={creationUnavailable?.description} />}
    </>
  } else if (pathname === '/join') {
    screen = <JoinEntry hash={hash} codeEntry={codeEntry} currentGuest={session.data}
      navigate={navigate} background={landing} reportFailure={reportFailure} />
  } else if (!roomView) {
    screen = <RouteFailure report={reportFailure} reason={copy("Сторінку не знайдено.", "Page not found.")} />
  } else {
    screen = <RealRoom key={id} guest={guest} id={id} sessionPending={session.isPending} sessionError={session.error}
      reportFailure={reportFailure} navigate={navigate} onSessionLost={() => {
        clearCodeDraft()
        onSessionLost()
      }} />
  }

  return <>
    <a className="skip-link" href="#main" onClick={(event) => { event.preventDefault(); document.getElementById('main')?.focus() }}>{copy('До вмісту', 'Skip to content')}</a>
    {(!roomView || personalRoom) && <RealHeader />}
    <RoomDeletion guest={guest} onAccepted={roomId => {
      if (id === roomId) navigate('/', true)
    }}>{screen}</RoomDeletion>
  </>
}
