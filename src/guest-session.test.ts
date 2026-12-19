import { afterEach, describe, expect, it, vi } from 'vitest'
import { onlineManager, QueryClient } from '@tanstack/react-query'
import { ApiError } from './api'
import { identityApi } from './identity-api'
import { allowanceKey, guestKey, makeGuestSession, roomsKey } from './guest-session'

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
