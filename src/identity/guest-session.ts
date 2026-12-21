import { QueryClient, queryOptions } from '@tanstack/react-query'
import { ApiError, isAmbiguousWrite } from '../transport/api'
import { identityApi } from './identity-api'
import type { AccessPreview } from './identity-api'
import { installQueryFocus } from './query-focus'

installQueryFocus()

const sessionKey = ['session'] as const
export const identityChanged = new ApiError(409, 'identity_changed')
export const guestKey = (guestId: string) => ['guest', guestId] as const
export const roomsKey = (guestId: string) => [...guestKey(guestId), 'rooms'] as const
export const allowanceKey = (guestId: string) => [...guestKey(guestId), 'allowance'] as const
export const roomKey = (guestId: string, id: string) => [...guestKey(guestId), 'room', id] as const
export const expensesKey = (guestId: string, id: string) => [...roomKey(guestId, id), 'expenses'] as const
export const expenseKey = (guestId: string, roomId: string, id: string) => [...expensesKey(guestId, roomId), id] as const
export const settlementRoundsKey = (guestId: string, id: string) => [...roomKey(guestId, id), 'settlement-rounds'] as const
export const settlementRoundKey = (guestId: string, roomId: string, id: string) => [...settlementRoundsKey(guestId, roomId), id] as const
export const personalFinanceKey = (guestId: string, roomId: string) => [...roomKey(guestId, roomId), 'personal-finance'] as const
export const formerRoomsKey = (guestId: string) => [...guestKey(guestId), 'former-rooms'] as const

export function makeGuestSession(cache: QueryClient, transport = identityApi) {
  let initialization: Promise<string> | undefined
  let recovering = false
  let recoveryGeneration = 0
  let feedbackGuest = cache.getQueryData<string | null>(sessionKey)
  let feedbackEpoch = 0
  cache.getQueryCache().subscribe(({ query }) => {
    if (query.queryKey[0] !== sessionKey[0]) return
    const next = cache.getQueryData<string | null>(sessionKey)
    if (next !== feedbackGuest) {
      feedbackGuest = next
      feedbackEpoch++
    }
  })

  async function readGuest(signal?: AbortSignal, activity = false) {
    try { return (await transport.session(signal, activity)).guestId }
    catch (error) {
      if (error instanceof ApiError && error.code === 'session_required' && error.status === 401) return null
      throw error
    }
  }

  function clearPrevious(guestId: string | null) {
    const previous = cache.getQueryData<string | null>(sessionKey)
    if (previous && previous !== guestId) cache.removeQueries({ queryKey: guestKey(previous) })
  }

  async function verify(signal: AbortSignal, activity = false) {
    if (recovering) throw new ApiError(409, 'recovery_in_progress')
    const guestId = await readGuest(signal, activity)
    signal.throwIfAborted()
    clearPrevious(guestId)
    return guestId
  }

  const options = queryOptions({
    queryKey: sessionKey,
    queryFn: ({ signal }) => verify(signal),
    staleTime: 0,
    retry: false,
  })

  // The document entry can request renewal once. Subsequent observers and
  // reconnects use the normal passive query, including any retry after failure.
  function openDocument() {
    let activity = navigator.onLine
    return cache.fetchQuery({ ...options, queryFn: ({ signal }) => {
      const shouldRenew = activity
      activity = false
      return verify(signal, shouldRenew)
    } })
  }

  function recordActivity(expected: string) {
    return scoped(expected, async guest => {
      const session = await transport.session(undefined, true, guest)
      if (session.guestId !== guest) throw new ApiError(409, 'identity_changed')
    })
  }

  function ensure() {
    if (recovering) return Promise.reject(new ApiError(409, 'recovery_in_progress'))
    initialization ??= (async () => {
      const current = await cache.fetchQuery(options)
      if (current) return current
      const { guestId } = await transport.createSession()
      await cache.cancelQueries({ queryKey: sessionKey })
      clearPrevious(guestId)
      cache.setQueryData(sessionKey, guestId)
      return guestId
    })().finally(() => { initialization = undefined })
    return initialization
  }

  async function scoped<T>(expected: string, operation: (guest: string) => Promise<T>, signal?: AbortSignal,
    invalidation?: { isCurrent: () => boolean; onInvalidated: () => void }) {
    const generation = recoveryGeneration
    // A late refusal from the first A must not clear the new A after A → B → A.
    const epoch = feedbackEpoch
    const canInvalidate = () => !signal?.aborted && generation === recoveryGeneration &&
      epoch === feedbackEpoch && cache.getQueryData(sessionKey) === expected && (invalidation?.isCurrent() ?? true)
    try {
      signal?.throwIfAborted()
      if (recovering) throw new ApiError(409, 'recovery_in_progress')
      if (cache.getQueryData(sessionKey) !== expected) throw new ApiError(409, 'identity_changed')
      const result = await operation(expected)
      signal?.throwIfAborted()
      if (generation !== recoveryGeneration) throw new ApiError(409, 'identity_changed')
      if (cache.getQueryData(sessionKey) !== expected) throw new ApiError(409, 'identity_changed')
      return result
    } catch (error) {
      if (canInvalidate() && error instanceof ApiError &&
        (error.status === 401 && error.code === 'session_required' || error.status === 409 && error.code === 'identity_changed')) {
        const verification = cache.getQueryState(sessionKey)?.fetchStatus
        const interruptedVerification = verification === 'fetching' || verification === 'paused'
        await cache.cancelQueries({ queryKey: sessionKey, exact: true })
        if (canInvalidate()) {
          cache.setQueryData(sessionKey, null)
          cache.removeQueries({ queryKey: guestKey(expected) })
          invalidation?.onInvalidated()
          // Reject the old scope immediately, including a potentially stale
          // session response. If that cancellation interrupted wake/reconnect
          // verification, replace it with one current read; never replay the
          // scoped operation. Concurrent failures see the cleared scope and
          // cannot cancel this replacement.
          if (interruptedVerification && !recovering && generation === recoveryGeneration &&
            cache.getQueryData(sessionKey) === null) {
            void cache.fetchQuery(options).catch(() => undefined)
          }
        }
      }
      throw error
    }
  }

  async function verifyReceiverAfterLimit(token: string, confirmation: AccessPreview) {
    const actual = await readGuest().catch(() => undefined)
    const { receiver, purpose } = confirmation
    const expectedAnonymous = receiver.kind === 'anonymous'
    if (actual === undefined || (actual === null) !== expectedAnonymous) return false

    // The proof identifies the receiving cookie, even across sessions of the same guest.
    const preview = await transport.accessPreview(token, AbortSignal.timeout(15_000)).catch(() => undefined)
    if (preview?.purpose !== purpose || preview.receiver.kind !== receiver.kind) return false
    if (preview.receiver.kind !== 'anonymous') {
      if (!('proof' in receiver) || preview.receiver.proof !== receiver.proof) return false
    }

    cache.setQueryData(sessionKey, actual)
    return true
  }

  async function recover(token: string, confirmation: AccessPreview) {
    if (recovering) throw new ApiError(409, 'recovery_in_progress')
    recovering = true
    recoveryGeneration++
    try {
      await initialization?.catch(() => undefined)
      await cache.cancelQueries({ queryKey: sessionKey, exact: true })
      cache.removeQueries({ queryKey: ['guest'] })
      cache.setQueryData(sessionKey, null)

      let expected: string | undefined
      try {
        const receipt = await transport.redeemAccess(token, confirmation.receiver)
        if (receipt.purpose === confirmation.purpose) expected = receipt.guestId
      } catch (error) {
        if (error instanceof ApiError && error.status === 429) {
          const retryAt = error.retryAt ?? Date.now() + 60_000
          const canRetry = await verifyReceiverAfterLimit(token, confirmation)
          return { kind: 'rate-limited', error, retryAt, canRetry } as const
        }
        if (!isAmbiguousWrite(error)) throw error
      }

      const actual = await readGuest().catch(() => undefined)
      if (expected && actual === expected) {
        cache.setQueryData(sessionKey, expected)
        return { kind: 'recovered', purpose: confirmation.purpose, guest: expected } as const
      }
      return { kind: 'uncertain', hasSession: actual === undefined ? undefined : actual !== null } as const
    } finally {
      recovering = false
    }
  }

  function feedbackScope(expected: string | null | undefined) {
    const generation = recoveryGeneration
    const epoch = feedbackEpoch
    return () => !recovering && generation === recoveryGeneration && epoch === feedbackEpoch && feedbackGuest === expected
  }

  return { options, openDocument, recordActivity, ensure, scoped, recover, feedbackScope }
}

export const retryGuestRead = (attempt: number, error: unknown) =>
  attempt < 1 && error instanceof ApiError && (error.status === 0 || error.status >= 500)

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: retryGuestRead,
      retryOnMount: false,
      refetchOnReconnect: false,
      refetchOnWindowFocus: false,
    },
    mutations: { retry: false },
  },
})

export const guestSession = makeGuestSession(queryClient)
