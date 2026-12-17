import assert from 'node:assert/strict'
import console from 'node:console'
import { setTimeout } from 'node:timers/promises'
import { URL } from 'node:url'

export async function testRooms({ create, expectResponse, expectError, send, origin }) {
  const [owner, otherOwner, joiner, claimantA, claimantB, outsider] = await Promise.all(
    Array.from({ length: 6 }, () => create()),
  )
  const rooms = '/api/rooms'
  const preview = '/api/invitations/preview'
  const join = '/api/invitations/join'
  const post = (guest, data) => ({ method: 'POST', cookie: guest.cookie, data })
  const read = (guest) => ({ cookie: guest.cookie })
  const json = async (path, status, options) => (await expectResponse(path, status, options)).json()
  const state = () => json('/__fixture', 200, post(owner, { action: 'room-state' }))
  const fixture = (action) => expectResponse('/__fixture', 204, post(owner, { action }))
  const createRoom = (guest, name) => json(rooms, 201, post(guest, { name, displayName: 'Organizer' }))
  const codePattern = /^[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$/

  function tokenFor(invitationUrl) {
    const link = new URL(invitationUrl)
    assert.equal(link.origin, origin)
    assert.equal(link.pathname, '/join')
    assert.equal(link.search, '')
    assert.match(link.hash, /^#[A-Za-z0-9_-]{43}$/)
    return link.hash.slice(1)
  }

  async function race(path, wave, requests, expected, code) {
    const results = await Promise.all(requests.map((options) =>
      send(path, { ...options, headers: { 'X-Test-Wave': wave } })))
    assert.deepEqual(results.map(({ status }) => status).sort(), expected)
    for (const result of results) {
      assert.equal(result.headers.get('X-Test-Arrivals'), '2')
      assert.equal(result.headers.get('Cache-Control'), 'no-store')
    }
    const loser = results.find(({ status }) => status === expected[1])
    assert.deepEqual(await loser.json(), { error: { code } })
    const winner = results.findIndex(({ status }) => status < 300)
    return { winner, payload: await results[winner].json() }
  }

  await expectError(rooms, 401, 'session_required')
  await expectError(rooms, 403, 'invalid_origin', {
    ...post(owner, { name: 'Cross-origin room', displayName: 'Organizer' }), from: 'https://other.example',
  })
  const validNames = { name: 'Trip', displayName: 'Organizer' }
  for (const invalid of [
    { guestId: otherOwner.guestId }, { name: '   ' }, { displayName: 'A\u202e' },
    { currency: null }, { currency: 'eur' }, { currency: 'EUR', extra: true },
  ]) {
    await expectError(rooms, 400, 'invalid_body', post(owner, { ...validNames, ...invalid }))
  }
  await expectError(rooms, 413, 'body_too_large', {
    ...post(owner), headers: { 'Content-Type': 'application/json' }, body: ' '.repeat(1025),
  })
  const creationCount = async () => {
    const buckets = await json('/__fixture', 200, post(owner, { action: 'capacity-admission' }))
    return buckets.reduce((sum, day) => sum + day.successful_creations, 0)
  }
  const creationsBefore = await creationCount()
  const beforeCreate = await state()
  const expectedOwner = { 'X-Expected-Guest-Id': owner.guestId }
  const verified = await json('/api/session', 200, read(owner))
  assert.equal(verified.guestId, owner.guestId)
  await expectError(rooms, 409, 'identity_changed', {
    ...post(otherOwner, { name: 'Wrong session', displayName: 'Organizer' }), headers: expectedOwner,
  })
  await expectError(rooms, 401, 'session_required', { headers: expectedOwner })
  await expectError(rooms, 400, 'invalid_expected_guest', { ...read(owner), headers: { 'X-Expected-Guest-Id': 'invalid' } })
  assert.deepEqual(await state(), beforeCreate, 'A cookie switch creates no room, profile, or invitation')
  await fixture('room-fail-invite')
  try {
    await expectError(rooms, 500, 'room_operation_failed', post(owner, { name: 'Roll back', displayName: 'Organizer' }))
    assert.deepEqual(await state(), beforeCreate, 'A failed invitation insert left a room or organizer participant')
  } finally {
    await fixture('clear')
  }

  const names = ['Room A', 'Room B']
  const { payload: first, winner: createdIndex } = await race(rooms, 'create-room',
    names.map(name => post(owner, { name, displayName: 'Organizer' })),
    [201, 429], 'room_day_used')
  assert.equal(await creationCount(), creationsBefore + 1)
  const allowance = await json('/api/rooms/allowance', 200, read(owner))
  assert.equal(allowance.remaining, 0)
  assert.equal(allowance.resetAt, first.room.createdAt + 86400)

  const persisted = await state()
  assert.equal(persisted.rooms.length, beforeCreate.rooms.length + 1)
  const saved = persisted.rooms.find(room => room.organizer_guest_id === owner.guestId)
  assert.ok(saved)
  const members = persisted.roster.filter(member => member.room_id === saved.id)
  assert.deepEqual(members.map(member => member.guest_id), [owner.guestId])
  const alpha = first.room
  assert.deepEqual(Object.keys(first).sort(), ['invitationUrl', 'joinCode', 'room'])
  assert.deepEqual(alpha, {
    id: saved.id, name: names[createdIndex], currency: 'UAH', createdAt: saved.created_at, closedAt: null,
    participantId: members[0].id, isOrganizer: true, membershipVersion: 0, rosterVersion: 1,
    nameRevision: 0, canDelete: true, firstUsedAt: null,
  })
  const alphaToken = tokenFor(first.invitationUrl)
  const alphaCode = first.joinCode
  const membershipHeader = { headers: { 'X-SplitParty-Membership': '1' } }
  const versionedToken = { token: alphaToken, versioned: true }
  const memberPreview = await json(preview, 200, { ...post(owner, versionedToken), ...membershipHeader })
  assert.equal(memberPreview.activeMember, true)
  const guestPreview = await json(preview, 200, { ...post(outsider, versionedToken), ...membershipHeader })
  assert.equal(guestPreview.activeMember, false)
  const oldPreview = await json(preview, 200, post(owner, versionedToken))
  assert.deepEqual(memberPreview, { ...oldPreview, activeMember: true })
  assert.match(alphaCode, codePattern)
  assert.equal(persisted.invitations.filter((i) => i.room_id === alpha.id).length, 1)
  assert.equal(persisted.invitations.find((i) => i.room_id === alpha.id).join_code, alphaCode.replace('-', ''))

  const forcedCode = { 'X-Test-Room-Code': alphaCode.replace('-', '') }
  const createBeta = post(otherOwner, { name: '  Other   room  ', displayName: 'Organizer', currency: 'EUR' })
  const beforeCollisions = await creationCount()
  await expectError(rooms, 500, 'room_operation_failed', {
    ...createBeta, headers: { ...forcedCode, 'X-Test-Room-Code-Collisions': '4' },
  })
  assert.deepEqual(await state(), persisted, 'Exhausted code collisions left partial rows')
  assert.equal(await creationCount(), beforeCollisions, 'Exhausted code collisions spent shared capacity')
  const second = await json(rooms, 201, {
    ...createBeta, headers: { ...forcedCode, 'X-Test-Room-Code-Collisions': '3' },
  })
  assert.equal(await creationCount(), beforeCollisions + 1, 'Only the successful attempt should count')
  assert.match(second.joinCode, codePattern)
  assert.notEqual(second.joinCode, alphaCode)
  const beta = second.room
  assert.equal(beta.name, 'Other room')
  assert.equal(beta.currency, 'EUR')
  const betaToken = tokenFor(second.invitationUrl)
  assert.notEqual(alphaToken, betaToken)
  const path = (id, suffix = '') => `${rooms}/${id}${suffix}`
  const detail = (id, guest) => json(path(id), 200, read(guest))
  const add = (id, guest, displayName) => json(path(id, '/participants'), 201, post(guest, { displayName }))

  await expectError(path(alpha.id), 404, 'room_not_found', read(outsider))
  await expectError(path(alpha.id, '/participants'), 404, 'room_not_found', post(outsider, { displayName: 'Intruder' }))
  await expectError(path(alpha.id, '/invitation'), 404, 'room_not_found', read(otherOwner))
  await expectError(preview, 401, 'session_required', { method: 'POST', data: { token: alphaToken } })
  await expectError(preview, 404, 'invitation_not_found', post(outsider, { token: 'Z'.repeat(43) }))
  assert.deepEqual(await json(path(alpha.id, '/invitation'), 200, read(owner)), { invitationUrl: first.invitationUrl, joinCode: alphaCode })
  await expectError(preview, 400, 'invalid_body', post(outsider, { code: alphaCode, token: alphaToken }))
  await expectError(preview, 400, 'invalid_body', post(outsider, {}))
  await expectError(preview, 400, 'invalid_body', post(outsider, { code: 'ABCDEFGI' }))
  await expectError(preview, 401, 'session_required', { method: 'POST', data: { code: alphaCode } })
  const unknownCode = alphaCode === '0000-0000' ? '1111-1111' : '0000-0000'
  await expectError(preview, 404, 'invitation_not_found', post(outsider, { code: unknownCode }))

  const max = await add(alpha.id, owner, '  ＭＡＸ\u00a0   Kim  ')
  assert.equal(max.displayName, 'ＭＡＸ Kim')
  await expectError(path(alpha.id, '/participants'), 409, 'name_taken', post(owner, { displayName: 'max kim' }))
  const { room: { rosterVersion: offeredVersion } } = await detail(alpha.id, owner)
  assert.deepEqual(await json(join, 409, post(outsider, { token: alphaToken, displayName: 'MAX\u2009KIM' })),
    { error: { code: 'name_taken', profile: { displayName: max.displayName, claimed: false, id: max.id, rosterVersion: offeredVersion } } })
  const spare = await add(alpha.id, owner, 'Spare')
  const expectedClaimant = { 'X-Expected-Guest-Id': claimantA.guestId }
  assert.deepEqual(await json('/api/session', 200, read(claimantA)), { guestId: claimantA.guestId })
  const beforeClaim = await state()
  for (const identity of [{ participantId: spare.id }, { displayName: 'Wrong session join' }]) {
    await expectError(join, 409, 'identity_changed', {
      ...post(claimantB, { token: alphaToken, ...identity }), headers: expectedClaimant,
    })
  }
  assert.deepEqual(await state(), beforeClaim, 'A cookie switch leaves the profile unclaimed and adds no membership')
  for (const route of [rooms, path(beta.id), path(beta.id, '/invitation')]) {
    await expectError(route, 409, 'identity_changed', { ...read(otherOwner), headers: expectedOwner })
  }
  await expectError(preview, 409, 'identity_changed', { ...post(claimantB, { token: alphaToken }), headers: expectedClaimant })
  await expectError(path(alpha.id, '/invitation'), 404, 'room_not_found', {
    ...read(otherOwner), headers: { 'X-Expected-Guest-Id': otherOwner.guestId },
  })
  assert.deepEqual(await json(path(alpha.id), 200, { ...read(owner), headers: expectedOwner }), await detail(alpha.id, owner))
  const otherMax = await add(beta.id, otherOwner, 'max kim')
  await expectError(join, 404, 'invitation_or_profile_not_found', post(outsider, { code: alphaCode, participantId: otherMax.id }))
  await expectError(join, 400, 'invalid_body', post(outsider, { token: alphaToken, code: alphaCode, participantId: max.id }))
  await expectError(join, 400, 'invalid_body', post(outsider, { token: alphaToken, participantId: max.id, guestId: owner.guestId }))
  await expectError(join, 400, 'invalid_body', post(outsider, { token: alphaToken, participantId: max.id, displayName: 'Other' }))
  const discovery = await json(preview, 200, post(outsider, { token: alphaToken }))
  assert.deepEqual(await json(preview, 200, post(outsider, { code: ` ${alphaCode.toLowerCase().replace('-', ' - ')} ` })), discovery)
  assert.deepEqual(Object.keys(discovery).sort(), ['claimedCount', 'claimedDisplayNames', 'participantCount', 'retainedProfileCount', 'room', 'unclaimedParticipants'])
  assert.equal(discovery.participantCount, 3)
  assert.equal(discovery.claimedCount, 1)
  assert.deepEqual(discovery.claimedDisplayNames, ['Organizer'])
  assert.deepEqual(discovery.room, { id: alpha.id, name: alpha.name })
  assert.deepEqual(discovery.unclaimedParticipants.map(({ id }) => id).sort(), [max.id, spare.id].sort())
  assert.ok(!JSON.stringify(discovery).includes(alphaToken))
  await expectError(path(alpha.id), 404, 'room_not_found', read(outsider))

  const claimants = [claimantA, claimantB]
  const claimResult = await race(join, 'claim-same-profile',
    claimants.map((guest) => post(guest, { code: alphaCode, participantId: max.id })),
    [200, 409], 'profile_unavailable')
  const winner = claimants[claimResult.winner]
  assert.deepEqual(claimResult.payload, { roomId: alpha.id, participantId: max.id })
  assert.equal((await detail(alpha.id, winner)).room.participantId, max.id)
  await expectError(join, 409, 'already_joined', post(winner, { token: alphaToken, participantId: spare.id }))
  await expectError(join, 409, 'already_joined', post(winner, { code: alphaCode, displayName: 'Second membership' }))
  await expectError(path(alpha.id, '/delete'), 403, 'organizer_required', post(winner))
  const memberWrite = post(winner, { displayName: 'New profile' })
  const beforeMemberWrite = await state()
  await expectError(path(alpha.id, '/participants'), 409, 'identity_changed', { ...memberWrite, headers: expectedOwner })
  assert.deepEqual(await state(), beforeMemberWrite)
  const memberProfile = await json(path(alpha.id, '/participants'), 201, {
    ...memberWrite, headers: { 'X-Expected-Guest-Id': winner.guestId },
  })
  assert.equal(memberProfile.claimed, false)
  await expectError(path(alpha.id, '/participants'), 409, 'name_taken', post(winner, { displayName: ' NEW  PROFILE ' }))
  assert.deepEqual(await json(path(alpha.id, '/invitation'), 200, read(winner)),
    { invitationUrl: first.invitationUrl, joinCode: alphaCode })
  assert.deepEqual(await json(join, 409, post(outsider, { code: alphaCode, displayName: 'max kim' })),
    { error: { code: 'name_taken', profile: { displayName: max.displayName, claimed: true } } })
  const afterClaim = await json(preview, 200, post(outsider, { token: alphaToken }))
  assert.deepEqual(afterClaim.unclaimedParticipants.sort((a, b) => a.displayName.localeCompare(b.displayName)),
    [{ id: memberProfile.id, displayName: 'New profile' }, { id: spare.id, displayName: 'Spare' }])
  const profileGuest = await create()
  assert.deepEqual(await json(join, 200, post(profileGuest, { token: alphaToken, participantId: memberProfile.id })),
    { roomId: alpha.id, participantId: memberProfile.id })
  const claimedState = await state()
  assert.equal(claimedState.roster.find(({ id }) => id === max.id).guest_id, winner.guestId)
  assert.equal(claimedState.roster.find(({ id }) => id === spare.id).guest_id, null)
  assert.equal(claimedState.roster.find(({ id }) => id === otherMax.id).guest_id, null)

  await Promise.all([
    json(join, 201, post(joiner, { token: alphaToken, displayName: 'Alex' })),
    json(join, 201, post(joiner, { code: second.joinCode, displayName: 'Alex' })),
  ])
  assert.deepEqual(new Set((await json(rooms, 200, read(joiner))).rooms.map(({ id }) => id)), new Set([alpha.id, second.room.id]))
  assert.deepEqual(await json(join, 200, post(profileGuest, { code: second.joinCode, participantId: otherMax.id })),
    { roomId: second.room.id, participantId: otherMax.id })
  const own = await json(rooms, 201, {
    ...post(joiner, { name: 'Own room', displayName: 'Organizer' }), headers: forcedCode,
  })
  assert.equal(own.room.isOrganizer, true)
  const secondRoom = post(joiner, { name: 'Second room', displayName: 'Alex' })
  const cooldown = await expectResponse(rooms, 429, secondRoom)
  assert.deepEqual(await cooldown.json(), { error: { code: 'room_day_used' } })
  assert.equal(cooldown.headers.get('Retry-After'), new Date((own.room.createdAt + 86400) * 1000).toUTCString())
  await expectResponse('/__fixture', 204, {
    method: 'POST', data: { action: 'calculator-cooldown-expire', id: joiner.guestId },
  })
  await expectError(rooms, 409, 'active_room_exists', secondRoom)

  assert.deepEqual(await json(path(alpha.id, '/delete'), 200, post(owner)), { purgePending: false })
  for (const guest of [owner, joiner, outsider]) {
    await expectError(path(alpha.id), 404, 'room_not_found', read(guest))
    await expectError(path(alpha.id, '/invitation'), 404, 'room_not_found', read(guest))
  }
  await expectError(preview, 404, 'invitation_not_found', post(outsider, { token: alphaToken }))
  await expectError(join, 404, 'invitation_not_found', post(outsider, { token: alphaToken, displayName: 'Too late' }))
  await expectError(join, 404, 'invitation_or_profile_not_found', post(outsider, { token: alphaToken, participantId: spare.id }))
  for (const code of [alphaCode, unknownCode]) {
    await expectError(preview, 404, 'invitation_not_found', post(outsider, { code }))
    await expectError(join, 404, 'invitation_not_found', post(outsider, { code, displayName: 'Too late' }))
    await expectError(join, 404, 'invitation_or_profile_not_found', post(outsider, { code, participantId: spare.id }))
  }
  const removed = await state()
  assert.ok(!removed.roster.some(p => p.room_id === alpha.id))
  assert.ok(!removed.invitations.some(p => p.room_id === alpha.id))
  await expectError(rooms, 429, 'room_day_used', post(owner, { name: 'Replacement room', displayName: 'Organizer' }))
  await expectResponse('/__fixture', 204, {method:'POST', data:{action:'calculator-cooldown-expire',id:owner.guestId}})
  const replacement = await createRoom(owner, 'Replacement room')
  assert.deepEqual((await json(rooms, 200, read(owner))).rooms.map(({ id }) => id).sort(), [replacement.room.id])

  const rosterOwner = await create()
  const rosterRoom = await createRoom(rosterOwner, 'Claim races')
  const link = { token: tokenFor(rosterRoom.invitationUrl) }
  const target = await add(rosterRoom.room.id, rosterOwner, 'Reserved')
  const removable = await add(rosterRoom.room.id, rosterOwner, 'Spare')
  async function holdInvitation(operation, path, options, whileHeld, status, code) {
    const headers = { 'X-Test-Write-Hold': operation }
    const result = send(path, { ...options, headers: { 'X-Test-Invite-Probe': operation } })
    let arrived = false
    try {
      for (let attempt = 0; attempt < 100 && !arrived; attempt++) {
        arrived = (await json('/__write-hold', 200, { headers })).arrived
        if (!arrived) await setTimeout(10)
      }
      assert.ok(arrived, 'Invitation probe did not reach ' + operation)
      await whileHeld()
    } finally {
      await expectResponse('/__write-hold', 200, { method: 'POST', headers })
    }
    const response = await result
    assert.equal(response.status, status)
    assert.deepEqual(await response.json(), { error: { code } })
  }
  for (const [operation, endpoint, data] of [
    ['preview', preview, link],
    ['join', join, { ...link, displayName: 'Revoked during join' }],
    ['claim', join, { ...link, participantId: target.id }],
    ['duplicate', join, { token: betaToken, displayName: 'Organizer' }],
  ]) {
    const actor = await create()
    const before = await state()
    await holdInvitation(operation, endpoint, post(actor, data),
      () => expectResponse('/api/session', 204, { cookie: actor.cookie, method: 'DELETE' }), 401, 'session_required')
    assert.deepEqual(await state(), before)
  }
  const claimant = await create()
  const versioned = () => json(preview, 200, post(claimant, { ...link, versioned: true }))
  for (const [subject, action] of [[target, 'rename-profile'], [removable, 'remove-profile']]) {
    const before = await versioned()
    const member = (await detail(rosterRoom.room.id, rosterOwner)).room
    let afterChange
    await holdInvitation('claim', join, post(claimant, { ...link, participantId: subject.id, rosterVersion: before.rosterVersion }), async () => {
      await json(path(rosterRoom.room.id, '/' + action), 200, post(rosterOwner, {
        participantId: subject.id, actorVersion: member.membershipVersion, rosterVersion: before.rosterVersion,
        ...(action === 'rename-profile' && { displayName: 'Renamed' }),
      }))
      afterChange = await state()
    }, 409, 'preview_changed')
    assert.deepEqual(await state(), afterChange)
  }
  const fresh = await versioned()
  assert.deepEqual(fresh.unclaimedParticipants, [{ id: target.id, displayName: 'Renamed' }])
  assert.equal((await json(join, 200, post(claimant, { ...link, participantId: target.id, rosterVersion: fresh.rosterVersion }))).participantId, target.id)
  await holdInvitation('retrieve', path(rosterRoom.room.id, '/invitation'), read(rosterOwner),
    () => expectResponse('/api/session', 204, { cookie: rosterOwner.cookie, method: 'DELETE' }), 401, 'session_required')

  await fixture('room-code-limit-clear')
  const limiter = await json('/__fixture', 200, post(owner, { action: 'room-code-clock', id: owner.guestId }))
  assert.deepEqual(limiter, { accepted: 12, throttled: 1, next: null })
  await fixture('room-code-global-deny')
  try {
    for (const [endpoint, data] of [[preview, { code: second.joinCode }],
      [join, { code: second.joinCode, displayName: 'Throttled' }]]) {
      const throttled = await expectResponse(endpoint, 429, post(outsider, data))
      assert.deepEqual(await throttled.json(), { error: { code: 'room_code_rate_limited' } })
      assert.match(throttled.headers.get('Retry-After'), /^([1-9]|[1-5][0-9]|60)$/)
      assert.equal(throttled.headers.get('Cache-Control'), 'no-store')
    }
    assert.equal((await json(preview, 200, post(outsider, { token: betaToken }))).room.id, beta.id)
  } finally {
    await fixture('room-code-limit-clear')
  }

  const recovery = await json('/api/recovery', 201, post(joiner))
  const restored = await expectResponse('/api/recovery/redeem', 200, {
    method: 'POST', data: { token: new URL(recovery.recoveryUrl).hash.slice(1) },
  })
  assert.deepEqual(await restored.json(), { guestId: joiner.guestId })
  const recoveredCookie = restored.headers.get('Set-Cookie').split(';')[0]
  const restoredRooms = (await json(rooms, 200, { cookie: recoveredCookie })).rooms
  assert.deepEqual(new Set(restoredRooms.map(({ id }) => id)), new Set([own.room.id, second.room.id]))
  assert.equal(restoredRooms.find(({ id }) => id === own.room.id).isOrganizer, true)
  await expectError(rooms, 401, 'session_required', read(joiner))
  console.log('Rooms D1 integration passed: token and code, collision retry and rollback, code throttling, concurrent claims, direct deletion and recovered ownership.')
}
