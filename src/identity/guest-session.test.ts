import { afterEach, describe, expect, it, vi } from 'vitest'
import { onlineManager, QueryClient } from '@tanstack/react-query'
import { ApiError } from '../transport/api'
import { identityApi } from './identity-api'
import { allowanceKey, expenseKey, expensesKey, guestKey, makeGuestSession, roomKey, roomsKey } from './guest-session'

const caches: QueryClient[] = []
const sessionKey = ['session'] as const
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
function fixture(read: typeof identityApi.session, redeemAccess = identityApi.redeemAccess) {
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  caches.push(cache)
  cache.setQueryData(sessionKey, 'old-guest')
  cache.setQueryData(roomsKey('old-guest'), ['private-old-room'])
  return { cache, session: makeGuestSession(cache, { ...identityApi, session: read, redeemAccess }) }
}
afterEach(() => { caches.splice(0).forEach(cache => cache.clear()) })

describe('guest identity verification racing old scoped requests', () => {
  it('removes the old guest’s queries and rejects a successful write arriving after a verified switch', async () => {
    const { cache, session } = fixture(async () => ({ guestId: 'new-guest' }))
    cache.setQueryData(allowanceKey('old-guest'), { remaining: 1 })
    const receipt = deferred<string>()
    const write = session.scoped('old-guest', () => receipt.promise)

    await cache.fetchQuery(session.options)
    expect(cache.getQueryData(roomsKey('old-guest'))).toBeUndefined()
    expect(cache.getQueryData(allowanceKey('old-guest'))).toBeUndefined()
    cache.setQueryData(roomsKey('new-guest'), ['another-room'])
    receipt.resolve('created-room')

    await expect(write).rejects.toMatchObject({ status: 409, code: 'identity_changed' })
    expect(cache.getQueryData(sessionKey)).toBe('new-guest')
    expect(cache.getQueryData(roomsKey('new-guest'))).toEqual(['another-room'])
  })

  it.each([[409, 'identity_changed'], [401, 'session_required']] as const)(
    'replaces a cancelled in-flight verification after %s without replaying the operation', async (status, code) => {
      const older = deferred<{ guestId: string }>()
      const fresh = deferred<{ guestId: string }>()
      let oldSignal: AbortSignal | undefined
      const read = vi.fn<typeof identityApi.session>().mockImplementationOnce(signal => { oldSignal = signal; return older.promise })
        .mockImplementationOnce(() => fresh.promise)
      const { cache, session } = fixture(read)
      const oldVerification = cache.fetchQuery(session.options).catch(() => undefined)
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
      const operation = vi.fn().mockRejectedValue(new ApiError(status, code))
      await expect(session.scoped('old-guest', operation)).rejects.toMatchObject({ status, code })
      expect(cache.getQueryData(guestKey('old-guest'))).toBeUndefined()
      expect(cache.getQueryData([...guestKey('old-guest'), 'rooms'])).toBeUndefined()
      expect(cache.getQueryData(sessionKey)).toBeNull()
      expect(oldSignal?.aborted).toBe(true)
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
      fresh.resolve({ guestId: 'current-guest' })
      await vi.waitFor(() => expect(cache.getQueryData(sessionKey)).toBe('current-guest'))
      // A transport ignoring cancellation still cannot revive the old identity.
      older.resolve({ guestId: 'old-guest' })
      await oldVerification
      expect(cache.getQueryData(sessionKey)).toBe('current-guest')
      expect(operation).toHaveBeenCalledTimes(1)
    })

  it('coalesces concurrent old-scope failures into one replacement verification', async () => {
    const older = deferred<{ guestId: string }>(), fresh = deferred<{ guestId: string }>()
    const read = vi.fn<typeof identityApi.session>().mockImplementationOnce(() => older.promise).mockImplementationOnce(() => fresh.promise)
    const { cache, session } = fixture(read)
    const oldVerification = cache.fetchQuery(session.options).catch(() => undefined)
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
    const failures = Array.from({ length: 3 }, () => session.scoped('old-guest', () => Promise.reject(new ApiError(409, 'identity_changed'))))
    expect((await Promise.allSettled(failures)).every(result => result.status === 'rejected')).toBe(true)
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    fresh.resolve({ guestId: 'current-guest' })
    await vi.waitFor(() => expect(cache.getQueryData(sessionKey)).toBe('current-guest'))
    older.resolve({ guestId: 'old-guest' }); await oldVerification
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('does not clear a new verified identity when an old failure arrives later', async () => {
    const failure = deferred<never>()
    const read = vi.fn<typeof identityApi.session>().mockResolvedValue({ guestId: 'current-guest' })
    const { cache, session } = fixture(read)
    const operation = session.scoped('old-guest', () => failure.promise).catch(error => error)
    await cache.fetchQuery(session.options)
    cache.setQueryData([...guestKey('current-guest'), 'rooms'], ['current-room'])
    failure.reject(new ApiError(409, 'identity_changed'))
    expect(await operation).toMatchObject({ code: 'identity_changed' })
    expect(cache.getQueryData(sessionKey)).toBe('current-guest')
    expect(cache.getQueryData([...guestKey('current-guest'), 'rooms'])).toEqual(['current-room'])
    expect(read).toHaveBeenCalledTimes(1)
  })

  it.each([[409, 'identity_changed'], [401, 'session_required']] as const)(
    'keeps the new A session after a stale %s across A → B → A', async (status, code) => {
      const read = vi.fn<typeof identityApi.session>()
        .mockResolvedValueOnce({ guestId: 'other-guest' }).mockResolvedValueOnce({ guestId: 'old-guest' })
      const { cache, session } = fixture(read)
      const failure = deferred<never>()
      const operation = session.scoped('old-guest', () => failure.promise)
      await cache.fetchQuery(session.options)
      await cache.fetchQuery(session.options)
      cache.setQueryData(roomsKey('old-guest'), ['current-room'])
      const cancel = vi.spyOn(cache, 'cancelQueries')

      failure.reject(new ApiError(status, code))
      await expect(operation).rejects.toMatchObject({ status, code })
      expect(cancel).not.toHaveBeenCalled()
      expect(cache.getQueryData(sessionKey)).toBe('old-guest')
      expect(cache.getQueryData(roomsKey('old-guest'))).toEqual(['current-room'])

      // A rejection from the current session must still clear its private data.
      await expect(session.scoped('old-guest', () => Promise.reject(new ApiError(status, code)))).rejects.toMatchObject({ status, code })
      expect(cache.getQueryData(sessionKey)).toBeNull()
      expect(cache.getQueryData(roomsKey('old-guest'))).toBeUndefined()
      expect(read).toHaveBeenCalledTimes(2)
    })

  it('rechecks the guest generation after cancellation before clearing a returning guest', async () => {
    const { cache, session } = fixture(vi.fn())
    const onInvalidated = vi.fn()
    vi.spyOn(cache, 'cancelQueries').mockImplementationOnce(async () => {
      cache.setQueryData(sessionKey, 'other-guest')
      cache.setQueryData(sessionKey, 'old-guest')
      cache.setQueryData(roomsKey('old-guest'), ['current-room'])
    })
    const failure = new ApiError(401, 'session_required')
    await expect(session.scoped('old-guest', () => Promise.reject(failure), undefined, {
      isCurrent: () => true, onInvalidated,
    })).rejects.toBe(failure)
    expect(cache.getQueryData(sessionKey)).toBe('old-guest')
    expect(cache.getQueryData(roomsKey('old-guest'))).toEqual(['current-room'])
    expect(onInvalidated).not.toHaveBeenCalled()
  })

  it('keeps ordinary expired sessions fail-closed without introducing an automatic retry', async () => {
    const read = vi.fn<typeof identityApi.session>()
    const { cache, session } = fixture(read)
    await expect(session.scoped('old-guest', () => Promise.reject(new ApiError(401, 'session_required')))).rejects.toMatchObject({ status: 401 })
    expect(cache.getQueryData(sessionKey)).toBeNull()
    expect(cache.getQueryData([...guestKey('old-guest'), 'rooms'])).toBeUndefined()
    expect(read).not.toHaveBeenCalled()
  })

  it('does not loop or restore private state when the replacement verification fails', async () => {
    const older = deferred<{ guestId: string }>()
    const read = vi.fn<typeof identityApi.session>().mockImplementationOnce(() => older.promise)
      .mockRejectedValueOnce(new ApiError(503, 'service_unavailable'))
    const { cache, session } = fixture(read)
    const oldVerification = cache.fetchQuery(session.options).catch(() => undefined)
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
    await expect(session.scoped('old-guest', () => Promise.reject(new ApiError(409, 'identity_changed')))).rejects.toMatchObject({ status: 409 })
    await vi.waitFor(() => expect(cache.getQueryState(sessionKey)?.status).toBe('error'))
    expect(cache.getQueryData(sessionKey)).toBeNull()
    expect(read).toHaveBeenCalledTimes(2)
    older.resolve({ guestId: 'old-guest' }); await oldVerification
    expect(cache.getQueryData(sessionKey)).toBeNull()
  })

  it('marks only the document entry and keeps ordinary verification passive', async () => {
    vi.stubGlobal('navigator', { onLine: true })
    try {
      const read = vi.fn<typeof identityApi.session>().mockResolvedValue({ guestId: 'old-guest' })
      const { cache, session } = fixture(read)
      await session.openDocument()
      await cache.fetchQuery(session.options)
      await session.recordActivity('old-guest')
      expect(read.mock.calls.map(([, activity, expected]) => [activity, expected])).toEqual([
        [true, undefined], [false, undefined], [true, 'old-guest'],
      ])

      await expect(session.recordActivity('obsolete-guest')).rejects.toMatchObject({ code: 'identity_changed' })
      expect(read).toHaveBeenCalledTimes(3)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('resumes one replacement verification after reconnecting a paused query', async () => {
    const online = onlineManager.isOnline()
    const read = vi.fn<typeof identityApi.session>().mockResolvedValue({ guestId: 'online-guest' })
    const { cache, session } = fixture(read)
    const operation = vi.fn().mockRejectedValue(new ApiError(401, 'session_required'))
    cache.mount()
    try {
      onlineManager.setOnline(false)
      const oldVerification = cache.fetchQuery(session.options).catch(() => undefined)
      expect(cache.getQueryState(sessionKey)?.fetchStatus).toBe('paused')
      await expect(session.scoped('old-guest', operation)).rejects.toMatchObject({ status: 401 })
      await oldVerification
      expect(cache.getQueryState(sessionKey)?.fetchStatus).toBe('paused')
      expect(cache.getQueryData(sessionKey)).toBeNull()
      expect(cache.getQueryData([...guestKey('old-guest'), 'rooms'])).toBeUndefined()
      expect(read).not.toHaveBeenCalled()
      onlineManager.setOnline(true)
      await vi.waitFor(() => expect(cache.getQueryData(sessionKey)).toBe('online-guest'))
      expect(read).toHaveBeenCalledTimes(1)
      expect(operation).toHaveBeenCalledTimes(1)
    } finally {
      onlineManager.setOnline(online)
      cache.unmount()
    }
  })

  it('keeps the explicitly recovered identity when cancelled session reads finish late', async () => {
    const first = deferred<{ guestId: string }>()
    const replacement = deferred<{ guestId: string }>()
    const read = vi.fn<typeof identityApi.session>().mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => replacement.promise).mockResolvedValueOnce({ guestId: 'recovered-guest' })
    const redeemAccess = vi.fn<typeof identityApi.redeemAccess>().mockResolvedValue({ guestId: 'recovered-guest', purpose: 'connect' })
    const { cache, session } = fixture(read, redeemAccess)
    const original = cache.fetchQuery(session.options).catch(() => undefined)
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
    const operation = vi.fn().mockRejectedValue(new ApiError(409, 'identity_changed'))
    await expect(session.scoped('old-guest', operation)).rejects.toMatchObject({ status: 409 })
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2))
    await expect(session.recover('test-token', { purpose: 'connect', receiver: { kind: 'anonymous' } }))
      .resolves.toMatchObject({ kind: 'recovered', guest: 'recovered-guest' })
    replacement.resolve({ guestId: 'stale-replacement' })
    first.resolve({ guestId: 'old-guest' })
    await Promise.all([original, replacement.promise])
    expect(cache.getQueryData(sessionKey)).toBe('recovered-guest')
    expect(cache.getQueryData([...guestKey('old-guest'), 'rooms'])).toBeUndefined()
    expect(read).toHaveBeenCalledTimes(3)
    expect(operation).toHaveBeenCalledTimes(1)
    expect(redeemAccess).toHaveBeenCalledTimes(1)
  })
})

describe('guest session', () => {
  const first = '56c780fb-7d23-4b7f-8983-cd4f011da698'
  const second = 'c3bb0848-fa31-4f67-abc4-40aac333c3f7'
  const missing = new ApiError(401, 'session_required')

  it('invalidates an unverified retry scope when a browser session is first verified', () => {
    const cache = new QueryClient()
    const session = makeGuestSession(cache)
    const beforeSessionRead = session.feedbackScope(undefined)
    expect(beforeSessionRead()).toBe(true)
    cache.setQueryData(session.options.queryKey, null)
    expect(beforeSessionRead()).toBe(false)
    const anonymous = session.feedbackScope(null)
    cache.setQueryData(session.options.queryKey, first)
    cache.setQueryData(session.options.queryKey, null)
    expect(anonymous()).toBe(false)
  })

  it('invalidates feedback synchronously across A, B, A and same-profile recovery', async () => {
    const cache = new QueryClient()
    const session = makeGuestSession(cache, {
      ...identityApi, session: async () => ({ guestId: first }),
      redeemAccess: async () => ({ guestId: first, purpose: 'transfer' }),
    })
    await session.ensure()
    const old = session.feedbackScope(first)
    expect(old()).toBe(true)
    cache.setQueryData(session.options.queryKey, second)
    expect(old()).toBe(false)
    cache.setQueryData(session.options.queryKey, first)
    expect(old()).toBe(false)
    const beforeRecovery = session.feedbackScope(first)
    const recovery = session.recover('synthetic', { purpose: 'transfer', receiver: { kind: 'anonymous' } })
    expect(beforeRecovery()).toBe(false)
    await expect(recovery).resolves.toMatchObject({ kind: 'recovered', guest: first })
    expect(beforeRecovery()).toBe(false)
    expect(session.feedbackScope(first)()).toBe(true)
  })
  it('restores the current identity without issuing a new one', async () => {
    const createSession = vi.fn()
    const session = makeGuestSession(new QueryClient(), { ...identityApi, session: async () => ({ guestId: first }), createSession })
    await expect(session.ensure()).resolves.toBe(first)
    expect(createSession).not.toHaveBeenCalled()
  })

  it('deduplicates concurrent initialization and never creates on network failure', async () => {
    const createSession = vi.fn(async () => ({ guestId: first }))
    const read = vi.fn().mockRejectedValueOnce(missing).mockRejectedValueOnce(new ApiError(0, 'network_failure'))
    const session = makeGuestSession(new QueryClient(), { ...identityApi, session: read, createSession })
    await expect(Promise.all([session.ensure(), session.ensure(), session.ensure()])).resolves.toEqual([first, first, first])
    expect(createSession).toHaveBeenCalledTimes(1)
    await expect(session.ensure()).rejects.toMatchObject({ code: 'network_failure' })
    expect(createSession).toHaveBeenCalledTimes(1)
  })

  it('discards stale data on a Worker mismatch and preserves other scopes', async () => {
    const read = vi.fn().mockResolvedValueOnce({ guestId: first }).mockResolvedValueOnce({ guestId: second })
    const cache = new QueryClient()
    const session = makeGuestSession(cache, { ...identityApi, session: read })
    await session.ensure()
    cache.setQueryData(roomsKey(first), ['first membership'])
    cache.setQueryData(roomKey(first, 'first room'), 'private roster')
    cache.setQueryData(expensesKey(first, 'first room'), 'old expenses')
    cache.setQueryData(expenseKey(first, 'first room', 'first expense'), 'old detail')
    cache.setQueryData(expensesKey(second, 'second room'), 'other guest expenses')
    cache.setQueryData(roomsKey(second), ['second membership'])
    const operation = vi.fn(async () => { throw new ApiError(409, 'identity_changed') })
    await expect(session.scoped(first, operation)).rejects.toMatchObject({ code: 'identity_changed' })
    expect(operation).toHaveBeenCalledExactlyOnceWith(first)
    expect(read).toHaveBeenCalledTimes(1)
    expect(cache.getQueryData(roomsKey(first))).toBeUndefined()
    expect(cache.getQueryData(roomKey(first, 'first room'))).toBeUndefined()
    expect(cache.getQueryData(expensesKey(first, 'first room'))).toBeUndefined()
    expect(cache.getQueryData(expenseKey(first, 'first room', 'first expense'))).toBeUndefined()
    expect(cache.getQueryData(expensesKey(second, 'second room'))).toBe('other guest expenses')
    expect(cache.getQueryData(roomsKey(second))).toEqual(['second membership'])
    await expect(session.scoped(first, operation)).rejects.toMatchObject({ code: 'identity_changed' })
    expect(operation).toHaveBeenCalledTimes(1)
    await expect(session.ensure()).resolves.toBe(second)
  })

  it('discards old in-flight results when the local session changes before they finish', async () => {
    const read = vi.fn().mockResolvedValueOnce({ guestId: first }).mockResolvedValueOnce({ guestId: second })
    const cache = new QueryClient()
    const session = makeGuestSession(cache, { ...identityApi, session: read })
    await session.ensure()
    await expect(session.scoped(first, async () => {
      await session.ensure()
      return 'old response'
    })).rejects.toMatchObject({ code: 'identity_changed' })
    await expect(session.scoped(second, async (guest) => guest)).resolves.toBe(second)
  })

  it.each([
    { status: 401, code: 'session_required', timing: 'before' },
    { status: 409, code: 'identity_changed', timing: 'before' },
    { status: 401, code: 'session_required', timing: 'during' },
    { status: 409, code: 'identity_changed', timing: 'during' },
  ])('ignores stale status $status when the operation ends $timing cache cancellation', async ({ status, code, timing }) => {
    const cache = new QueryClient()
    const session = makeGuestSession(cache, { ...identityApi, session: async () => ({ guestId: first }) })
    await session.ensure()
    cache.setQueryData(roomsKey(first), ['active room'])
    cache.setQueryData(roomsKey(second), ['unrelated room'])
    const controller = new AbortController()
    let rejectReply: (error: ApiError) => void = () => {}
    let finishCancellation: () => void = () => {}
    let startCancellation: () => void = () => {}
    const reply = new Promise<never>((_, reject) => { rejectReply = reject })
    const cancelled = new Promise<void>((resolve) => { finishCancellation = resolve })
    const cancellationStarted = new Promise<void>((resolve) => { startCancellation = resolve })
    const cancel = vi.spyOn(cache, 'cancelQueries').mockImplementationOnce(() => {
      startCancellation()
      return cancelled
    })
    const onInvalidated = vi.fn()
    const result = session.scoped(first, () => reply, controller.signal, {
      isCurrent: () => true, onInvalidated,
    }).catch((error: unknown) => error)
    if (timing === 'before') controller.abort()
    rejectReply(new ApiError(status, code))
    if (timing === 'during') {
      await cancellationStarted
      controller.abort()
      cache.setQueryData(session.options.queryKey, second)
      finishCancellation()
    }
    expect(await result).toMatchObject({ code })
    expect(cancel).toHaveBeenCalledTimes(timing === 'before' ? 0 : 1)
    expect(onInvalidated).not.toHaveBeenCalled()
    expect(cache.getQueryData(session.options.queryKey)).toBe(timing === 'before' ? first : second)
    expect(cache.getQueryData(roomsKey(first))).toEqual(['active room'])
    expect(cache.getQueryData(roomsKey(second))).toEqual(['unrelated room'])
  })

  it('requires the redeemed guest to match the actual cookie and discards the old cache', async () => {
    const cache = new QueryClient()
    const read = vi.fn().mockResolvedValueOnce({ guestId: first }).mockResolvedValueOnce({ guestId: second })
    const redeemAccess = vi.fn(async () => ({ guestId: second, purpose: 'transfer' as const }))
    const createSession = vi.fn()
    const session = makeGuestSession(cache, { ...identityApi, session: read, redeemAccess, createSession })
    await session.ensure()
    cache.setQueryData(roomsKey(first), { rooms: ['old room'] })
    await expect(session.recover('example', { purpose: 'transfer', receiver: { kind: 'anonymous' } })).resolves.toEqual({ kind: 'recovered', purpose: 'transfer', guest: second })
    expect(cache.getQueryData(roomsKey(first))).toBeUndefined()
    await expect(session.scoped(second, async (guest) => guest)).resolves.toBe(second)
    expect(createSession).not.toHaveBeenCalled()
    expect(redeemAccess).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('treats lost or mismatched recovery responses as uncertain (response=%s)', async (received) => {
    const cache = new QueryClient()
    const redeemAccess = vi.fn(async () => {
      if (!received) throw new ApiError(0, 'network_failure')
      return { guestId: second, purpose: 'transfer' as const }
    })
    const createSession = vi.fn()
    const read = vi.fn(async () => ({ guestId: first }))
    const session = makeGuestSession(cache, { ...identityApi, session: read, redeemAccess, createSession })
    await expect(session.recover('example', { purpose: 'transfer', receiver: { kind: 'anonymous' } })).resolves.toEqual({ kind: 'uncertain', hasSession: true })
    expect(read).toHaveBeenCalledTimes(1)
    expect(redeemAccess).toHaveBeenCalledTimes(1)
    expect(createSession).not.toHaveBeenCalled()
    await expect(session.scoped(first, async (guest) => guest)).rejects.toMatchObject({ code: 'identity_changed' })
  })

  it.each(['connect', 'transfer'] as const)('restores only the verified receiver after a refused %s', async (purpose) => {
    const cache = new QueryClient()
    const receiver = { kind: 'other-profile', proof: 'original' } as const
    const refusal = new ApiError(429, 'http_error', 12345)
    const redeemAccess = vi.fn().mockRejectedValue(refusal)
    const checking = deferred<void>()
    const resume = deferred<void>()
    const accessPreview = vi.fn(async () => {
      checking.resolve()
      await resume.promise
      return { purpose, receiver }
    })
    const session = makeGuestSession(cache, { ...identityApi, session: async () => ({ guestId: first }), redeemAccess, accessPreview })
    const recovery = session.recover('example', { purpose, receiver })
    await checking.promise
    try {
      await expect(session.ensure()).rejects.toMatchObject({ code: 'recovery_in_progress' })
    } finally {
      resume.resolve()
    }
    await expect(recovery).resolves.toEqual({
      kind: 'rate-limited', error: refusal, retryAt: 12345, canRetry: true,
    })
    const sameReceiver = session.feedbackScope(first)
    await cache.fetchQuery(session.options)
    expect(sameReceiver()).toBe(true)
    expect(redeemAccess).toHaveBeenCalledTimes(1)
    expect(accessPreview).toHaveBeenCalledTimes(1)
  })

  it.each(['changed-cookie', 'changed-purpose', 'changed-kind', 'session-read-failed', 'preview-failed'] as const)(
    'does not retain a refused redemption when receiver verification is %s', async (failure) => {
      const cache = new QueryClient()
      const receiver = { kind: 'other-profile', proof: 'original' } as const
      const refusal = new ApiError(429, 'http_error')
      const redeemAccess = vi.fn().mockRejectedValue(refusal)
      const accessPreview = vi.fn(async () => {
        if (failure === 'preview-failed') throw refusal
        if (failure === 'changed-purpose') return { purpose: 'connect' as const, receiver }
        if (failure === 'changed-kind') return { purpose: 'transfer' as const, receiver: { ...receiver, kind: 'same-profile' as const } }
        return { purpose: 'transfer' as const, receiver: { ...receiver, proof: 'different-cookie' } }
      })
      const session = makeGuestSession(cache, { ...identityApi, redeemAccess, accessPreview, session: async () => {
        if (failure === 'session-read-failed') throw refusal
        return { guestId: first }
      } })
      await expect(session.recover('example', { purpose: 'transfer', receiver })).resolves.toMatchObject({
        kind: 'rate-limited', error: refusal, canRetry: false,
      })
      expect(session.feedbackScope(first)()).toBe(false)
      expect(redeemAccess).toHaveBeenCalledTimes(1)
    },
  )

  it('discards an in-flight session read across redemption', async () => {
    const cache = new QueryClient()
    let completeOldRead: (value: { guestId: string }) => void = () => {}
    const oldRead = new Promise<{ guestId: string }>((resolve) => { completeOldRead = resolve })
    const read = vi.fn().mockImplementationOnce(() => oldRead).mockResolvedValueOnce({ guestId: second })
    const session = makeGuestSession(cache, { ...identityApi, session: read, redeemAccess: async () => ({ guestId: second, purpose: 'transfer' }) })
    const pending = cache.fetchQuery(session.options).catch(() => undefined)
    await expect(session.recover('example', { purpose: 'transfer', receiver: { kind: 'anonymous' } })).resolves.toEqual({ kind: 'recovered', purpose: 'transfer', guest: second })
    completeOldRead({ guestId: first })
    await pending
    await expect(session.scoped(second, async (guest) => guest)).resolves.toBe(second)
  })
})
