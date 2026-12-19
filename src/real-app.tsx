import { clearOtherAttempts, isRetiredPaymentMarker } from './expense-attempt'
import { useEffect, useState } from 'react'
import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ApiError, isId } from './api'
import { useApiCopy, useCopy } from './language'
import { guestSession, identityChanged, queryClient } from './guest-session'
import { LiveCalculations } from './live-calculations'
import { CreateRoom } from './rooms/create/CreateRoom'
import { RoomCreationLimits } from './rooms/create/RoomCreationLimits'
import { useCreationLimits } from './rooms/create/use-creation-limits'
import { LinkEntry } from './rooms/join/LinkEntry'
import { ProfileInvitationEntry } from './rooms/join/ProfileInvitationEntry'
import { JoinRoom, openInvitation } from './rooms/join/JoinRoom'
import type { JoinDraft } from './rooms/join/JoinRoom'
import { isActiveOwnedRoom, membershipOptions } from './rooms/memberships'
import { roomPath } from './rooms/navigation'
import type { Navigate } from './rooms/navigation'
import { profileInvitationPrefix } from '../domain/invitation-preview'
import { QueryProblem, RouteFailure, useRateLimitDeadline, useRetryPending } from './route-failure'
import type { LandingProblem, ReportFailure } from './route-failure'
import { RoomDeletion } from './rooms/RoomDeletion'
import { Landing } from './room-entry'
import { RealHeader } from './ui'
import { FormerRooms, Memberships } from './rooms/RoomLists'
import { RealRoom } from './rooms/RealRoom'

export function RealApp({ pathname, hash, navigate, recovering = false, onSessionLost, reportFailure, landingProblem }: {
  pathname: string; hash: string; navigate: Navigate; recovering?: boolean
  onSessionLost: () => void
  reportFailure: ReportFailure
  landingProblem?: LandingProblem
}) {
  const { apiMessage } = useApiCopy()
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
  const activeOwned = roomsVerified ? memberships.data.rooms.find(isActiveOwnedRoom) : undefined
  const canCreate = recovering || session.isSuccess && (!guest || roomsVerified) && !activeOwned
  const checkAvailability = !recovering && (creatingRoom || pathname === '/' && canCreate)
  const { allowance, availability, creationUnavailable } = useCreationLimits(
    hasLanding ? allowanceActor : undefined, checkAvailability,
  )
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
    screen = <>
      {landing}
      {creatingRoom && <CreateRoom navigate={navigate} currentGuest={allowanceActor} activeOwned={activeOwned}
        refetchAllowance={allowance.refetch} refetchAvailability={availability.refetch}
        creationUnavailable={creationUnavailable?.description} />}
    </>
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
    <RoomDeletion guest={guest} onAccepted={roomId => {
      if (id === roomId) navigate('/', true)
    }}>{screen}</RoomDeletion>
  </>
}
