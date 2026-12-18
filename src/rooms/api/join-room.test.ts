import { afterEach, describe, expect, it, vi } from 'vitest'
import { appendInvitationPage, previewInvitation, previewInvitationPage, previewProfileInvitation, redeemProfileInvitation, restoreMembership } from './join-room'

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

  it('binds an unclaimed page to the current roster on receipt and again on append', async () => {
    const signal = new AbortController().signal
    const page = { group: 'unclaimed', offset: 50, participantCount: 51, claimedCount: 0, rosterVersion: 3 } as const
    const unclaimedParticipants = Array.from({ length: 50 }, (_, index) => ({
      id: '00000000-0000-0000-0000-' + String(index).padStart(12, '0'), displayName: 'Person ' + index,
    }))
    const preview = { room, participantCount: 51, claimedCount: 0, rosterVersion: 3, claimedDisplayNames: [], unclaimedParticipants }
    const next = { ...page, room, unclaimedParticipants: [{ id: participantId, displayName: 'Max' }] }
    const fetch = stubRequests().mockResolvedValueOnce(Response.json(next))

    const received = await previewInvitationPage(guest, credential, page, room, signal)
    expect(fetch).toHaveBeenCalledWith('/api/invitations/preview', expect.objectContaining({
      method: 'POST', headers, body: JSON.stringify({ ...credential, page }),
    }))
    expect(appendInvitationPage(preview, received).unclaimedParticipants).toHaveLength(51)
    expect(() => appendInvitationPage({ ...preview, rosterVersion: 4 }, received)).toThrow('invalid_response')

    fetch.mockResolvedValueOnce(Response.json({ ...next, rosterVersion: 2 }))
    await expect(previewInvitationPage(guest, credential, page, room, signal)).rejects.toMatchObject({ code: 'invalid_response' })
  })
})

describe('joining a room', () => {
  it('sends both Restore versions in the body, including zero, and rejects malformed receipts', async () => {
    const target = { roomId: room.id }
    const fetch = stubRequests().mockResolvedValueOnce(Response.json(receipt))

    await expect(restoreMembership(guest, target, 0, 7)).resolves.toEqual(receipt)
    expect(fetch).toHaveBeenCalledWith('/api/invitations/restore', expect.objectContaining({
      method: 'POST', headers, body: JSON.stringify({ ...target, membershipVersion: 0, rosterVersion: 7 }),
    }))

    fetch.mockResolvedValueOnce(Response.json({ roomId: room.id }))
    await expect(restoreMembership(guest, target, 0, 7)).rejects.toMatchObject({ code: 'invalid_response' })
  })

  it('keeps profile-token preview and redemption separate from ordinary credentials', async () => {
    const profileToken = 't'.repeat(43)
    const preview = { room, profile: { id: participantId, displayName: 'Max' }, claimedCount: 0, claimedDisplayNames: [] }
    const fetch = stubRequests()
      .mockResolvedValueOnce(Response.json(preview))
      .mockResolvedValueOnce(Response.json(receipt))
      .mockResolvedValueOnce(Response.json({ ...preview, claimedCount: 1 }))

    const signal = new AbortController().signal
    await expect(previewProfileInvitation(guest, profileToken, signal)).resolves.toEqual(preview)
    await expect(redeemProfileInvitation(guest, profileToken)).resolves.toEqual(receipt)
    const post = expect.objectContaining({ method: 'POST', headers, body: JSON.stringify({ profileToken }) })
    expect(fetch).toHaveBeenNthCalledWith(1, '/api/invitations/preview', post)
    expect(fetch).toHaveBeenNthCalledWith(2, '/api/invitations/join', post)
    await expect(previewProfileInvitation(guest, profileToken, signal)).rejects.toMatchObject({ code: 'invalid_response' })
  })
})
