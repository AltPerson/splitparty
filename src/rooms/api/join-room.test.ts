import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  appendInvitationPage, joinRoom, loadInvitationPage, previewInvitation, previewProfileInvitation,
  redeemProfileInvitation, restoreMembership,
} from './join-room'

const guest = '56c780fb-7d23-4b7f-8983-cd4f011da698'
const room = { id: 'c3bb0848-fa31-4f67-abc4-40aac333c3f7', name: 'Trip' }
const participantId = 'e3d96a76-c9da-40b0-bf42-b8a832111f02'
const receipt = { roomId: room.id, participantId }
const credential = { code: '0000-0000' }
const headers = { Accept: 'application/json', 'Content-Type': 'application/json', 'X-Expected-Guest-Id': guest }
const returning = { displayName: 'Max', membershipVersion: 0, allowed: true }
const returnPreview = { room, returning, rosterVersion: 7 }

function stubRequests() {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  return fetch
}

afterEach(() => vi.unstubAllGlobals())

describe('invitation previews', () => {
  it('requests membership and summary on the first page and accepts a denied return via code', async () => {
    const denied = { ...returnPreview, returning: { ...returning, allowed: false } }
    const fetch = stubRequests().mockResolvedValueOnce(Response.json(denied))

    await expect(previewInvitation(guest, credential)).resolves.toEqual({
      ...denied, participantCount: 0, claimedCount: 0, claimedDisplayNames: [], unclaimedParticipants: [],
    })
    expect(fetch).toHaveBeenCalledWith('/api/invitations/preview', expect.objectContaining({
      method: 'POST',
      headers: { ...headers, 'X-SplitParty-Membership': '1', 'X-SplitParty-Room-Summary': '1' },
      body: JSON.stringify({ ...credential, versioned: true }),
    }))
  })

  it('requires a permitted return to the requested room when entering by room ID', async () => {
    const target = { roomId: room.id }
    const fetch = stubRequests().mockResolvedValueOnce(Response.json(returnPreview))
    await expect(previewInvitation(guest, target)).resolves.toMatchObject(returnPreview)

    for (const invalid of [
      { room, participantCount: 0, claimedCount: 0, claimedDisplayNames: [], unclaimedParticipants: [] },
      { ...returnPreview, room: { ...room, id: guest } },
      { ...returnPreview, returning: { ...returning, allowed: false } },
      { ...returnPreview, returning: { ...returning, participantCount: 2, participantPreview: ['Max'] } },
      { ...returnPreview, returning: { ...returning, guestId: guest } },
      { ...returnPreview, rosterVersion: -1 },
    ]) {
      fetch.mockResolvedValueOnce(Response.json(invalid))
      await expect(previewInvitation(guest, target)).rejects.toMatchObject({ code: 'invalid_response' })
    }
  })

  it('validates bounded invitation previews and rejects duplicate or mis-scoped continuation rows', async () => {
    const header = { room, participantCount: 52, claimedCount: 51 }
    const claimedDisplayNames = Array.from({ length: 50 }, (_, index) => 'Учасник ' + index)
    const snapshot = { ...header, claimedDisplayNames, unclaimedParticipants: [{ id: participantId, displayName: 'Іра' }] }
    const fetch = stubRequests()
    fetch.mockResolvedValueOnce(Response.json(snapshot))
    const verified = await previewInvitation(guest, credential)
    expect(verified).toEqual(snapshot)
    for (const invalid of [
      { ...snapshot, guestId: guest }, { ...snapshot, claimedCount: 53 },
      { ...snapshot, claimedDisplayNames: ['ІРА', ...claimedDisplayNames.slice(1)] },
      { ...snapshot, unclaimedParticipants: [{ id: participantId, displayName: 'Іра', claimed: false }] },
    ]) {
      fetch.mockResolvedValueOnce(Response.json(invalid))
      await expect(previewInvitation(guest, credential)).rejects.toMatchObject({ code: 'invalid_response' })
    }
    const page = { group: 'claimed', offset: 50, participantCount: 52, claimedCount: 51 } as const
    const next = { ...header, ...page, claimedDisplayNames: ['Максим'] }
    fetch.mockResolvedValueOnce(Response.json(next))
    const signal = new AbortController().signal
    const continued = await loadInvitationPage({ guest, credential, preview: verified, group: 'claimed', signal })
    expect(appendInvitationPage(verified, continued).claimedDisplayNames.at(-1)).toBe('Максим')
    expect(() => appendInvitationPage(verified, { ...next, claimedDisplayNames: ['ІРА'] })).toThrow('invalid_response')
    for (const invalid of [
      { ...next, room: { ...room, id: participantId } },
      { ...next, group: 'unclaimed' },
      { ...next, offset: 51 },
      { ...next, claimedDisplayNames: [] },
      { ...next, unclaimedParticipants: [] },
    ]) {
      fetch.mockResolvedValueOnce(Response.json(invalid))
      await expect(loadInvitationPage({ guest, credential, preview: verified, group: 'claimed', signal }))
        .rejects.toMatchObject({ code: 'invalid_response' })
    }
  })

  it('binds an unclaimed page to the current roster on receipt and again on append', async () => {
    const signal = new AbortController().signal
    const page = { group: 'unclaimed', offset: 50, participantCount: 51, claimedCount: 0, rosterVersion: 3 } as const
    const unclaimedParticipants = Array.from({ length: 50 }, (_, index) => ({
      id: '00000000-0000-0000-0000-' + String(index).padStart(12, '0'), displayName: 'Person ' + index,
    }))
    const preview = { room, participantCount: 51, claimedCount: 0, rosterVersion: 3, claimedDisplayNames: [], unclaimedParticipants }
    const next = { ...page, room, unclaimedParticipants: [{ id: participantId, displayName: 'Max' }] }
    const fetch = stubRequests().mockResolvedValueOnce(Response.json(next))

    const received = await loadInvitationPage({ guest, credential, preview, group: 'unclaimed', signal })
    expect(fetch).toHaveBeenCalledWith('/api/invitations/preview', expect.objectContaining({
      method: 'POST', headers, body: JSON.stringify({ ...credential, page }),
    }))
    const appended = appendInvitationPage(preview, received)
    expect(appended.unclaimedParticipants).toEqual([...unclaimedParticipants, { id: participantId, displayName: 'Max' }])
    const duplicate = { ...next, unclaimedParticipants: [{ id: unclaimedParticipants[0].id, displayName: 'Max' }] }
    expect(() => appendInvitationPage(preview, duplicate)).toThrow('invalid_response')
    expect(() => appendInvitationPage({ ...preview, rosterVersion: 4 }, received)).toThrow('invalid_response')

    fetch.mockResolvedValueOnce(Response.json({ ...next, rosterVersion: 2 }))
    await expect(loadInvitationPage({ guest, credential, preview, group: 'unclaimed', signal }))
      .rejects.toMatchObject({ code: 'invalid_response' })
  })
})

describe('joining a room', () => {
  it.each([
    { version: 'zero', identity: { participantId, rosterVersion: 0 }, expected: { ...credential, participantId, rosterVersion: 0 } },
    { version: 'omitted', identity: { participantId }, expected: { ...credential, participantId } },
  ])('posts a selected participant with rosterVersion $version', async ({ identity, expected }) => {
    const fetch = stubRequests().mockResolvedValueOnce(Response.json(receipt))

    await expect(joinRoom(guest, credential, identity)).resolves.toEqual(receipt)

    expect(fetch).toHaveBeenCalledTimes(1)
    const [path, request] = fetch.mock.calls[0]
    expect(path).toBe('/api/invitations/join')
    expect(request.method).toBe('POST')
    expect(JSON.parse(request.body)).toStrictEqual(expected)
  })

  it('rejects a receipt for a different claimed participant but accepts a newly assigned ID', async () => {
    const selected = 'deef8f56-b417-4e8b-9a1e-a3b855e1f931'
    const fetch = stubRequests()
      .mockResolvedValueOnce(Response.json(receipt))
      .mockResolvedValueOnce(Response.json(receipt, { status: 201 }))

    await expect(joinRoom(guest, credential, { participantId: selected, rosterVersion: 7 }))
      .rejects.toMatchObject({ status: 200, code: 'invalid_response' })
    await expect(joinRoom(guest, credential, { displayName: 'Max' })).resolves.toEqual(receipt)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('sends both Restore versions in the body, including zero, and rejects malformed receipts', async () => {
    const target = { roomId: room.id }
    const fetch = stubRequests().mockResolvedValueOnce(Response.json(receipt))

    await expect(restoreMembership(guest, target, { membershipVersion: 0, rosterVersion: 7 })).resolves.toEqual(receipt)
    expect(fetch).toHaveBeenCalledWith('/api/invitations/restore', expect.objectContaining({
      method: 'POST', headers, body: JSON.stringify({ ...target, membershipVersion: 0, rosterVersion: 7 }),
    }))

    fetch.mockResolvedValueOnce(Response.json({ roomId: room.id }))
    await expect(restoreMembership(guest, target, { membershipVersion: 0, rosterVersion: 7 }))
      .rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('keeps profile-token preview and redemption separate from ordinary credentials', async () => {
    const profileToken = 't'.repeat(43)
    const preview = { room, profile: { id: participantId, displayName: 'Max' }, claimedCount: 0, claimedDisplayNames: [] }
    const fetch = stubRequests()
      .mockResolvedValueOnce(Response.json(preview))
      .mockResolvedValueOnce(Response.json(receipt))
      .mockResolvedValueOnce(Response.json({ ...preview, claimedCount: 1 }))

    const signal = new AbortController().signal
    await expect(previewProfileInvitation({ guest, profileToken }, signal)).resolves.toEqual(preview)
    await expect(redeemProfileInvitation({ guest, profileToken })).resolves.toEqual(receipt)
    const post = expect.objectContaining({ method: 'POST', headers, body: JSON.stringify({ profileToken }) })
    expect(fetch).toHaveBeenNthCalledWith(1, '/api/invitations/preview', post)
    expect(fetch).toHaveBeenNthCalledWith(2, '/api/invitations/join', post)
    await expect(previewProfileInvitation({ guest, profileToken }, signal))
      .rejects.toMatchObject({ code: 'invalid_response' })
  })
})
