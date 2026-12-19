import { afterEach, describe, expect, it, vi } from 'vitest'
import { identityApi } from './identity-api'

const first = '56c780fb-7d23-4b7f-8983-cd4f011da698'
const second = 'c3bb0848-fa31-4f67-abc4-40aac333c3f7'

afterEach(() => vi.unstubAllGlobals())

describe('session and profile access requests', () => {
  it('validates session responses and sends a cancellable credentialed read', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ guestId: first }))
      .mockResolvedValueOnce(Response.json({ guestId: 'invalid' }))
    vi.stubGlobal('fetch', fetch)
    await expect(identityApi.session(new AbortController().signal)).resolves.toEqual({ guestId: first })
    expect(fetch).toHaveBeenCalledWith('/api/session', expect.objectContaining({
      credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: expect.any(AbortSignal),
    }))
    await expect(identityApi.session()).rejects.toMatchObject({ status: 200, code: 'invalid_response' })
  })

  it('validates the exact guest in a read-only session status response', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ guestId: first }))
      .mockResolvedValueOnce(Response.json({ guestId: second }))
      .mockResolvedValueOnce(Response.json({ guestId: first, credential: 'extra' }))
    vi.stubGlobal('fetch', fetch)
    const signal = new AbortController().signal
    await expect(identityApi.sessionStatus(first, signal)).resolves.toEqual({ guestId: first })
    expect(fetch).toHaveBeenCalledWith('/api/session/status', expect.objectContaining({
      method: 'GET', body: undefined, cache: 'no-store', headers: { Accept: 'application/json', 'X-Expected-Guest-Id': first },
    }))
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(identityApi.sessionStatus(first, signal)).rejects.toMatchObject({ code: 'invalid_response' })
    }
  })
  it('requires both access cooldowns and rejects extra options', async () => {
    const retryAfter = { connect: 0, transfer: 45 }
    const options = { activeSessions: 1, maxActiveSessions: 3, retryAfter }
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(options))
    vi.stubGlobal('fetch', fetch)
    await expect(identityApi.accessOptions(first)).resolves.toEqual(options)
    for (const invalid of [{ activeSessions: 0 }, { retryAfter: { connect: 0 } },
      { retryAfter: { ...retryAfter, extra: 1 } }, { guestId: first }]) {
      fetch.mockResolvedValueOnce(Response.json({ ...options, ...invalid }))
      await expect(identityApi.accessOptions(first)).rejects.toMatchObject({ code: 'invalid_response' })
    }
  })

  it('sends the confirmed receiver proof and rejects unexpected redemption fields without replay', async () => {
    const receiver = { kind: 'other-profile', proof: 'a'.repeat(64) } as const
    const receipt = { purpose: 'transfer', guestId: first }
    const fetch = vi.fn().mockResolvedValueOnce(Response.json(receipt))
      .mockResolvedValueOnce(Response.json({ ...receipt, receiver }))
    vi.stubGlobal('fetch', fetch)
    await expect(identityApi.redeemAccess('example', receiver)).resolves.toEqual(receipt)
    expect(fetch).toHaveBeenCalledWith('/api/profile-access/redeem', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ token: 'example', receiver }),
    }))
    await expect(identityApi.redeemAccess('example', receiver)).rejects.toMatchObject({ code: 'invalid_response' })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('accepts only exact mode-specific credential URLs and read-only status payloads', async () => {
    const origin = 'https://splitparty.test'
    const fragment = '#' + 'A'.repeat(43)
    const credential = { purpose: 'connect', url: origin + '/connect' + fragment, expiresAt: 10, credentialId: second }
    const fetch = vi.fn()
    vi.stubGlobal('location', { origin })
    vi.stubGlobal('fetch', fetch)
    fetch.mockResolvedValueOnce(Response.json(credential))
    await expect(identityApi.issueAccess(first, 'connect')).resolves.toEqual(credential)
    for (const url of [origin + '/recover' + fragment, 'https://other.test/connect' + fragment,
      origin + '/connect?token=example' + fragment]) {
      fetch.mockResolvedValueOnce(Response.json({ ...credential, url }))
      await expect(identityApi.issueAccess(first, 'connect')).rejects.toMatchObject({ code: 'invalid_response' })
    }
    fetch.mockResolvedValueOnce(Response.json({ state: 'consumed' }))
    const signal = new AbortController().signal
    await expect(identityApi.accessStatus(first, second, signal)).resolves.toEqual({ state: 'consumed' })
    expect(fetch).toHaveBeenLastCalledWith('/api/profile-access/status', expect.objectContaining({
      method: 'GET', body: undefined, headers: { Accept: 'application/json', 'X-Expected-Guest-Id': first,
        'X-Profile-Access-Credential-Id': second },
    }))
    fetch.mockResolvedValueOnce(Response.json({ state: 'consumed', guestId: first }))
    await expect(identityApi.accessStatus(first, second, signal)).rejects.toMatchObject({ code: 'invalid_response' })
    fetch.mockResolvedValueOnce(Response.json({ purpose: 'connect', receiver: { kind: 'anonymous', guestId: second } }))
    await expect(identityApi.accessPreview(fragment.slice(1), signal)).rejects.toMatchObject({ code: 'invalid_response' })
  })
})
