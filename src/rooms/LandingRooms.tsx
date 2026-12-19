import { useQuery } from '@tanstack/react-query'
import { ApiError } from '../api'
import { guestSession, queryClient } from '../guest-session'
import { useCopy } from '../language'
import { QueryProblem, useRetryPending } from '../route-failure'
import type { LandingProblem } from '../route-failure'
import { membershipOptions } from './memberships'
import type { Navigate } from './navigation'
import { FormerRooms, Memberships } from './RoomLists'

export function useGuestRooms(pathname: string, hasLanding: boolean, recovering: boolean) {
  const refreshSessionOnWake = ({ state }: { state: { data: unknown; error: unknown } }) =>
    !(state.error instanceof ApiError && state.error.status === 429) && (!pathname.startsWith('/rooms/') || !state.data)
  const session = useQuery({ ...guestSession.options,
    enabled: !recovering,
    refetchOnWindowFocus: refreshSessionOnWake,
    refetchOnReconnect: refreshSessionOnWake,
  })
  const guest = !recovering && session.isSuccess ? session.data : null
  const memberships = useQuery({
    ...membershipOptions(guest ?? ''),
    enabled: hasLanding && Boolean(guest) && !recovering,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  })
  const roomsVerified = memberships.isSuccess && memberships.isFetchedAfterMount
  return { session, guest, memberships, roomsVerified, recovering }
}

export function LandingRooms({ state, landingProblem, navigate, focus }: {
  state: ReturnType<typeof useGuestRooms>
  landingProblem?: LandingProblem
  navigate: Navigate
  focus: boolean
}) {
  const { session, guest, memberships, roomsVerified, recovering } = state
  const copy = useCopy()
  const waitingToRetry = useRetryPending(landingProblem?.retryAt)
  async function checkLandingRooms(problem: LandingProblem) {
    if (!problem.valid()) return
    try {
      const result = await session.refetch({ throwOnError: true })
      if (result.data && problem.valid()) await queryClient.fetchQuery(membershipOptions(result.data))
      problem.checkedRooms?.()
    } catch { /* The landing query displays the failed read and keeps recovery available. */ }
  }

  return <>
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
        memberships.data.rooms.length ? <Memberships rooms={memberships.data.rooms} focus={focus} guest={guest} navigate={navigate} /> : null :
      !recovering && !landingProblem?.ownsSession && session.isError
        ? <QueryProblem error={session.error} busy={session.isFetching} announce={!landingProblem} retry={() => void session.refetch()} /> : null}
    {guest && !recovering && <FormerRooms guest={guest} navigate={navigate} />}
  </>
}
