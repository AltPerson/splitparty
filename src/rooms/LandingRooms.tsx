import { useQuery } from '@tanstack/react-query'
import { ApiError } from '../api'
import { guestSession, queryClient } from '../guest-session'
import { useCopy } from '../language'
import { QueryProblem, useRetryPending } from '../route-failure'
import type { LandingProblem } from '../route-failure'
import { membershipOptions } from './memberships'
import type { Navigate } from './navigation'
import { FormerRooms, Memberships } from './RoomLists'

export function useGuestRooms({ pathname, hasLanding, recovering }: {
  pathname: string
  hasLanding: boolean
  recovering: boolean
}) {
  const refreshSessionOnWake = ({ state }: { state: { data: unknown; error: unknown } }) =>
    !(state.error instanceof ApiError && state.error.status === 429) && (!pathname.startsWith('/rooms/') || !state.data)
  const session = useQuery({
    ...guestSession.options,
    enabled: !recovering,
    refetchOnWindowFocus: refreshSessionOnWake,
    refetchOnReconnect: refreshSessionOnWake,
  })
  // Null confirms an anonymous session. Undefined keeps creation limits unverified.
  const verifiedGuest = !recovering && session.isSuccess ? session.data : undefined
  const memberships = useQuery({
    ...membershipOptions(verifiedGuest ?? ''),
    enabled: hasLanding && Boolean(verifiedGuest),
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  })
  // Wait for a fresh list before showing rooms or enabling creation for a signed-in guest.
  const verifiedRooms = memberships.isSuccess && memberships.isFetchedAfterMount ? memberships.data.rooms : undefined
  return { session, verifiedGuest, memberships, verifiedRooms, recovering }
}

export function LandingRooms({ state, problem, navigate, focus }: {
  state: ReturnType<typeof useGuestRooms>
  problem?: LandingProblem
  navigate: Navigate
  focus: boolean
}) {
  const { session, verifiedGuest: guest, memberships, verifiedRooms, recovering } = state
  const copy = useCopy()
  const waitingToRetry = useRetryPending(problem?.retryAt)
  const checkingRooms = session.isFetching || memberships.isFetching

  async function checkLandingRooms() {
    if (!problem?.valid()) return
    try {
      const result = await session.refetch({ throwOnError: true })
      if (result.data && problem.valid()) await queryClient.fetchQuery(membershipOptions(result.data))
      problem.checkedRooms?.()
    } catch { /* The landing query displays the failed read and keeps recovery available. */ }
  }

  function currentRooms() {
    if (!guest) {
      if (recovering || problem?.ownsSession || !session.isError) return null
      return <QueryProblem error={session.error} busy={session.isFetching}
        announce={!problem} retry={() => void session.refetch()} />
    }
    if (memberships.isError) {
      return <QueryProblem error={memberships.error} busy={memberships.isFetching}
        announce={!problem} retry={() => void memberships.refetch()} />
    }
    if (!verifiedRooms) {
      return <p className="rooms-loading" role="status">
        <span className="spinner" aria-hidden="true" />{copy('Шукаємо мої кімнати…', 'Looking for my rooms…')}
      </p>
    }
    if (!verifiedRooms.length) return null
    return <Memberships rooms={verifiedRooms} focus={focus} guest={guest} navigate={navigate} />
  }

  return <>
    {problem && <section className="surface panel form-stack" aria-label={copy('Стан відкриття сторінки', 'Page status')}>
      <p className="field-error">{problem.message}</p>
      {problem.retry && <button className="button soft" type="button" onClick={problem.retry}
        disabled={waitingToRetry}>{copy('Спробувати ще раз', 'Try again')}</button>}
      {problem.checkedRooms && <button className="button soft" type="button" disabled={checkingRooms}
        aria-busy={checkingRooms || undefined}
        onClick={() => void checkLandingRooms()}>{copy('Перевірити мої кімнати', 'Check my rooms')}</button>}
    </section>}
    {currentRooms()}
    {guest && <FormerRooms guest={guest} navigate={navigate} />}
  </>
}
