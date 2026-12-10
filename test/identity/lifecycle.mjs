import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import console from 'node:console'
import { URL } from 'node:url'

export async function testLifecycle({ create, send, expectResponse }) {
  const [owner, member, peer, stranger] = await Promise.all(Array.from({ length: 4 }, () => create()))
  const init = (guest, method = 'GET', data, headers) => ({ method, cookie: guest.cookie, data, headers })
  const json = async (path, status, ...args) => (await expectResponse(path, status, init(...args))).json()
  const post = (path, status, guest, data, headers) => json(path, status, guest, 'POST', data, headers)
  const createRoom = (guest, name) => post('/api/rooms', 201, guest, { name, displayName: 'Мая' })
  const invite = (room) => ({ token: new URL(room.invitationUrl).hash.slice(1) })
  const home = await createRoom(owner, 'Карпати')
  const path = '/api/rooms/' + home.room.id
  const key = invite(home)
  const actor = home.room.participantId
  const join = (guest, name) => post('/api/invitations/join', 201, guest, { ...key, displayName: name })
  const [joined, other] = await Promise.all([join(member, 'Іра'), join(peer, 'Оля')])
  const details = (guest) => json(path, 200, guest)
  const profile = (guest) => details(guest).then(({ room }) => room)
  const intent = ({ membershipVersion, rosterVersion }) =>
    ({ 'X-Membership-Version': String(membershipVersion), 'X-Roster-Version': String(rosterVersion) })
  const leave = (guest, room) => post(path + '/membership', 200, guest,
    { action: 'leave', actorVersion: room.membershipVersion, rosterVersion: room.rosterVersion })
  async function change(guest, action, id, status = 200, actorVersionOverride) {
    const { room, participants } = await details(guest)
    const subjectVersion = participants.find((p) => p.id === id).membershipVersion
    return post(path + '/membership', status, guest, { action, subjectId: id, subjectVersion,
      actorVersion: actorVersionOverride ?? room.membershipVersion, rosterVersion: room.rosterVersion })
  }
  const preview = (guest, status = 200) => post('/api/invitations/preview', status, guest, { ...key, versioned: true })
  async function restore(guest, status = 200) {
    const offer = await preview(guest)
    assert.equal(offer.returning.allowed, status === 200)
    assert.equal('claimedDisplayNames' in offer, false)
    return post('/api/invitations/restore', status, guest, {
      ...key, membershipVersion: offer.returning.membershipVersion, rosterVersion: offer.rosterVersion,
    })
  }
  const expensePath = path + '/expenses'
  const draft = { description: 'Продукти', amount: 10000, payerId: actor, consumerIds: [joined.participantId, other.participantId] }
  assert.equal((await change(member, 'kick', other.participantId, 409)).error.code, 'membership_changed')
  const hostBefore = await profile(owner)
  assert.equal((await post(path + '/membership', 409, owner, {
    action: 'leave', actorVersion: hostBefore.membershipVersion, rosterVersion: hostBefore.rosterVersion,
  })).error.code, 'membership_changed')
  const { expense } = await post(expensePath, 201, owner, draft)
  const { expense: zeroShare } = await post(expensePath, 201, owner, { ...draft, description: 'Нульова частка', amount: 1 })
  assert.equal((await profile(owner)).canDelete, true)
  const stale = await profile(member)
  await leave(member, stale)
  for (const route of ['', '/invitation', '/expenses', '/settlements']) {
    assert.equal((await json(path + route, 404, member)).error.code, 'room_not_found')
  }
  const [formerHome] = (await json('/api/rooms/former', 200, member)).rooms
  assert.deepEqual({ ...formerHome, participantPreview: [...formerHome.participantPreview].sort() },
    { id: home.room.id, name: 'Карпати', pending: true, participantCount: 2, finalized: false, canReturn: true, participantPreview: ['Мая', 'Оля'] })
  const roomTarget = { roomId: home.room.id, versioned: true }
  const byRoom = await post('/api/invitations/preview', 200, member, roomTarget)
  await post('/api/invitations/preview', 404, stranger, roomTarget)
  await post('/api/invitations/join', 400, stranger, { roomId: home.room.id, displayName: 'Новий' })
  const revisions = { roomId: home.room.id, membershipVersion: byRoom.returning.membershipVersion, rosterVersion: byRoom.rosterVersion }
  await post('/api/invitations/restore', 409, stranger, revisions)
  await post('/api/invitations/restore', 409, member, { ...revisions, rosterVersion: revisions.rosterVersion + 1 })
  assert.deepEqual(await post('/api/invitations/restore', 200, member, revisions), joined)
  await post('/api/invitations/preview', 404, member, roomTarget)
  await leave(member, await profile(member))
  assert.equal((await json(path + '/calculations', 200, member)).pendingInvolvement, true)
  assert.equal((await json(path + '/calculations', 404, stranger)).error.code, 'room_not_found')
  assert.deepEqual(await restore(member), joined)
  const legacyEdit = { ...draft, expectedRevision: 1 }
  const legacySelection = { selection: [{ expenseId: expense.id, expectedRevision: 1 }] }
  for (const headers of [undefined, { 'X-Membership-Version': '0' }, { 'X-Roster-Version': String((await profile(owner)).rosterVersion) }]) {
    assert.equal((await json(expensePath + '/' + expense.id, 409, owner, 'PATCH', legacyEdit, headers)).error.code, 'membership_changed')
    assert.equal((await post(path + '/settlements/preview', 409, owner, legacySelection, headers)).error.code, 'membership_changed')
    assert.equal((await post(path + '/settlements', 409, owner, { ...legacySelection, confirmed: true }, headers)).error.code, 'membership_changed')
  }
  assert.equal((await post(expensePath, 409, member, draft, {
    ...intent(await profile(member)), 'X-Membership-Version': String(stale.membershipVersion),
  })).error.code, 'membership_changed')
  await change(owner, 'kick', other.participantId)
  assert.equal((await preview(peer)).returning.allowed, false)
  await post('/api/invitations/preview', 404, peer, roomTarget)
  const deniedOffer = await post('/api/invitations/preview', 200, peer, { ...key, versioned: true }, { 'X-SplitParty-Room-Summary': '1' })
  assert.equal('participantCount' in deniedOffer.returning, false)
  assert.equal('finalized' in deniedOffer.returning, false)
  await restore(peer, 409)
  assert.equal((await change(member, 'grant', other.participantId, 409, stale.membershipVersion)).error.code, 'membership_changed')
  await change(member, 'grant', other.participantId)
  await change(owner, 'revoke', other.participantId)
  assert.equal((await preview(peer)).returning.allowed, false)
  await change(member, 'grant', other.participantId)
  await leave(member, await profile(member))
  assert.equal((await preview(peer)).returning.allowed, true)
  assert.deepEqual(await restore(peer), other)

  const edit = expensePath + '/' + expense.id
  const { expense: renamed } = await json(edit, 200, owner, 'PATCH', { ...draft, description: 'Продукти для всіх', expectedRevision: 1 },
    intent(await profile(owner)))
  assert.deepEqual(renamed.consumerIds, [...draft.consumerIds].sort())
  const adjustment = { ...draft, amount: 10002, expectedRevision: 2 }
  const membership = await profile(owner)
  const zeroPath = expensePath + '/' + zeroShare.id
  await json(zeroPath, 200, owner, 'PATCH', { ...draft, description: 'Нульова частка', amount: 1,
    consumerIds: [other.participantId], expectedRevision: 1 }, intent(membership))
  await json(zeroPath, 200, owner, 'DELETE', { expectedRevision: 2 }, intent(membership))
  const blocked = await json(edit, 409, owner, 'PATCH', adjustment, intent(membership))
  assert.equal(blocked.error.code, 'departed_expense_impact')
  assert.deepEqual(blocked.error.impact.map((item) => [item.participantId, item.before, item.after]), [[joined.participantId, 5000, 5001]])
  const impactDigest = blocked.error.impactDigest
  assert.match(impactDigest, /^[a-f0-9]{64}$/)
  const differentDraft = await json(edit, 409, owner, 'PATCH', { ...adjustment, description: 'Інший підпис', impactDigest }, intent(membership))
  assert.equal(differentDraft.error.code, 'departed_expense_impact')
  assert.notEqual(differentDraft.error.impactDigest, impactDigest)
  const deletionImpact = await json(edit, 409, owner, 'DELETE', { expectedRevision: 2, impactDigest }, intent(membership))
  assert.deepEqual(deletionImpact.error.impact.map(({ participantId }) => participantId), [joined.participantId])
  const { expense: adjusted } = await json(edit, 200, owner, 'PATCH', { ...adjustment, impactDigest }, intent(membership))
  const selection = [{ expenseId: expense.id, expectedRevision: adjusted.revision }]
  assert.deepEqual((await post(path + '/settlements/preview', 200, owner, { selection }, intent(membership))).departedNames, ['Іра'])
  assert.equal((await post(path + '/settlements', 409, owner, { selection, confirmed: true }, intent(membership))).error.code,
    'departed_settlement_confirmation_required')
  await post(path + '/settlements', 201, owner, { selection, confirmed: true, confirmDeparted: true }, intent(membership))
  assert.equal((await profile(owner)).closedAt, null)
  await leave(peer, await profile(peer))
  const originalOffer = await preview(peer)
  assert.equal(originalOffer.returning.allowed, true)
  assert.equal('participantCount' in originalOffer.returning, false)
  const roomSummaryHeaders = { 'X-SplitParty-Room-Summary': '1' }
  const summaryOffer = await post('/api/invitations/preview', 200, peer, { ...key, versioned: true }, roomSummaryHeaders)
  assert.deepEqual(summaryOffer.returning, { ...originalOffer.returning, participantCount: 1, participantPreview: ['Мая'], finalized: true })
  assert.equal('claimedDisplayNames' in summaryOffer, false)
  const former = await json('/api/rooms/former', 200, peer)
  assert.deepEqual(former.rooms, [{ id: home.room.id, name: 'Карпати', pending: false, participantCount: 1, finalized: true, canReturn: true, participantPreview: ['Мая'] }])
  assert.deepEqual((await json('/api/rooms/former', 200, stranger)).rooms, [])

  const projection = (guest) => json(path + '/calculations', 200, guest)
  const personal = await projection(member)
  assert.deepEqual(personal.pairs, [{ peer: { id: actor, name: 'Мая' }, incoming: 0, outgoing: 5001,
    contributions: [{ id: expense.id, description: adjusted.description, allocationPolicy: 'payer_remainder_v1', direction: 'outgoing', amount: 5001 }] }])
  assert.equal(JSON.stringify(personal).includes(other.participantId), false)
  assert.equal((await projection(owner)).pairs.length, 2)
  assert.equal((await profile(owner)).canDelete, true)
  await post(path + '/delete', 200, owner)
  await post('/api/invitations/preview', 404, peer, roomTarget)
  for (const guest of [owner, member, peer]) {
    for (const suffix of ['', '/calculations']) await json(path + suffix, 404, guest)
    assert.ok(!(await json('/api/rooms', 200, guest)).rooms.some((room) => room.id === home.room.id))
  }

  const freshOwner = await create()
  const empty = await createRoom(freshOwner, 'Порожня')
  const emptyPath = '/api/rooms/' + empty.room.id
  const emptyMember = await create()
  await post('/api/invitations/join', 201, emptyMember, { ...invite(empty), displayName: 'Оля' })
  await post(emptyPath + '/delete', 200, freshOwner)
  await json(emptyPath, 404, emptyMember)
  await post(emptyPath + '/rename', 404, freshOwner, { name: 'Недоступна', actorVersion: empty.room.membershipVersion,
    nameRevision: empty.room.nameRevision })
  await post('/api/invitations/preview', 404, emptyMember, invite(empty))
  const racingOwner = await create()
  const racing = await createRoom(racingOwner, 'Одночасний запис')
  const racePath = '/api/rooms/' + racing.room.id
  const [deletion, insertion] = await Promise.all([
    send(racePath + '/delete', init(racingOwner, 'POST')),
    send(racePath + '/expenses', init(racingOwner, 'POST', {
      description: 'Перший запис', amount: 1, payerId: racing.room.participantId, consumerIds: [racing.room.participantId],
    })),
  ])
  assert.equal(deletion.status, 200)
  assert.ok([201, 404, 409].includes(insertion.status))
  await json(racePath, 404, racingOwner)
  assert.equal((await json('/api/rooms/allowance',200,racingOwner)).resetAt, racing.room.createdAt + 86400)

  const manager = await create()
  const managed = await createRoom(manager, 'Назва кімнати')
  const managePath = '/api/rooms/' + managed.room.id
  const managedMember = await create()
  await post('/api/invitations/join', 201, managedMember, { ...invite(managed), displayName: 'Оля' })
  const getManaged = (guest) => json(managePath, 200, guest)
  const remove = async (guest, id, status) => {
    const { room } = await getManaged(guest)
    return post(managePath + '/remove-profile', status, guest, {
      participantId: id, actorVersion: room.membershipVersion, rosterVersion: room.rosterVersion,
    })
  }
  const { id: unused } = await post(managePath + '/participants', 201, manager, { displayName: 'Степан' })
  const { id: referenced } = await post(managePath + '/participants', 201, manager, { displayName: 'Іра' })
  const { expense: protectedExpense } = await post(managePath + '/expenses', 201, manager, {
    description: 'Витрата на вільний профіль', amount: 100, payerId: managed.room.participantId, consumerIds: [referenced],
  })
  assert.equal((await remove(managedMember, referenced, 409)).error.code, 'profile_removal_unavailable')
  assert.equal((await remove(managedMember, managed.room.participantId, 409)).error.code, 'profile_removal_unavailable')
  const { expense: removedExpense } = await post(managePath + '/expenses', 201, manager, {
    description: 'Пізніше видалена', amount: 100, payerId: managed.room.participantId, consumerIds: [unused],
  })
  assert.equal((await remove(managedMember, unused, 409)).error.code, 'profile_removal_unavailable')
  await json(managePath + '/expenses/' + removedExpense.id, 200, manager, 'DELETE', { expectedRevision: 1 })
  const beforeRemove = (await getManaged(managedMember)).room.rosterVersion
  await remove(managedMember, unused, 200)
  const afterRemove = await getManaged(managedMember)
  assert.equal(afterRemove.room.rosterVersion, beforeRemove + 1)
  assert.equal(afterRemove.participants.some(({ id }) => id === unused), false)
  const renameProfile = (id, displayName, status) => post(managePath + '/rename-profile', status, managedMember, {
    participantId: id, actorVersion: afterRemove.room.membershipVersion, rosterVersion: afterRemove.room.rosterVersion, displayName,
  })
  assert.equal((await renameProfile(referenced, 'Оля', 409)).error.code, 'name_taken')
  const claimKey = invite(managed)
  const reviewed = await post('/api/invitations/preview', 200, stranger, { ...claimKey, versioned: true })
  assert.deepEqual(reviewed.unclaimedParticipants.find(({ id }) => id === referenced), { id: referenced, displayName: 'Іра' })
  assert.deepEqual(await renameProfile(referenced, 'Ірина', 200), { participantId: referenced, displayName: 'Ірина' })
  assert.equal((await getManaged(managedMember)).room.rosterVersion, afterRemove.room.rosterVersion + 1)
  assert.equal((await renameProfile(referenced, 'Інша', 409)).error.code, 'membership_changed')
  const claim = (status, rosterVersion) => post('/api/invitations/join', status, stranger,
    { ...claimKey, participantId: referenced, rosterVersion })
  assert.equal((await claim(409, reviewed.rosterVersion)).error.code, 'preview_changed')
  assert.equal((await getManaged(manager)).participants.find(({ id }) => id === referenced).claimed, false)
  const freshReview = await post('/api/invitations/preview', 200, stranger, { ...claimKey, versioned: true })
  assert.equal(freshReview.unclaimedParticipants.find(({ id }) => id === referenced).displayName, 'Ірина')
  assert.equal((await claim(200, freshReview.rosterVersion)).participantId, referenced)

  const rename = (status, guest, { nameRevision, membershipVersion }, name) => post(managePath + '/rename', status, guest,
    { name, nameRevision, actorVersion: membershipVersion })
  const opening = (await getManaged(managedMember)).room
  await rename(404, member, opening, 'Стороння назва')
  await post(managePath + '/rename', 400, managedMember, { name: 'Без версій', expectedName: opening.name })
  assert.deepEqual(await rename(200, managedMember, opening, 'Оновлена назва'), { name: 'Оновлена назва' })
  const competing = (await getManaged(manager)).room
  assert.equal(competing.nameRevision, opening.nameRevision + 1)
  assert.equal(competing.rosterVersion, opening.rosterVersion)
  assert.equal((await rename(409, manager, opening, 'Конкурентна назва')).error.code, 'room_name_changed')
  await rename(200, manager, competing, opening.name)
  assert.equal((await rename(409, managedMember, opening, 'Застаріла назва')).error.code, 'room_name_changed')

  const beforeLeave = (await getManaged(managedMember)).room
  await post(managePath + '/membership', 200, managedMember, {
    action: 'leave', actorVersion: beforeLeave.membershipVersion, rosterVersion: beforeLeave.rosterVersion,
  })
  await rename(404, managedMember, beforeLeave, 'Після виходу')
  const returning = await post('/api/invitations/preview', 200, managedMember, { ...claimKey, versioned: true })
  await post('/api/invitations/restore', 200, managedMember, { ...claimKey,
    membershipVersion: returning.returning.membershipVersion, rosterVersion: returning.rosterVersion })
  assert.equal((await rename(409, managedMember, beforeLeave, 'Збережено до виходу')).error.code, 'membership_changed')
  const afterReturn = (await getManaged(managedMember)).room
  assert.equal(afterReturn.nameRevision, beforeLeave.nameRevision)
  assert.equal(afterReturn.name, beforeLeave.name)
  await rename(200, managedMember, afterReturn, 'Актуальна назва')
  await post(managePath + '/settlements', 201, manager, {
    confirmed: true, selection: [{ expenseId: protectedExpense.id, expectedRevision: protectedExpense.revision }],
  }, intent((await getManaged(manager)).room))
  await rename(200, managedMember, (await getManaged(managedMember)).room, 'Інша')

  const outgoing = await createRoom(stranger, 'Оплати різних пар')
  const outgoingPath = '/api/rooms/' + outgoing.room.id
  const outgoingInvite = invite(outgoing)
  const [recipientGuest, unrelatedGuest] = await Promise.all([create(), create()])
  const [{ participantId: recipient }, { participantId: unrelated }] = await Promise.all([
    post('/api/invitations/join', 201, recipientGuest, { ...outgoingInvite, displayName: 'Іра' }),
    post('/api/invitations/join', 201, unrelatedGuest, { ...outgoingInvite, displayName: 'Оля' }),
  ])
  const { expense: mixed } = await post(outgoingPath + '/expenses', 201, stranger, {
    description: 'Дві окремі пари', amount: 10000, payerId: recipient,
    consumerIds: [outgoing.room.participantId, unrelated],
  })
  await post(outgoingPath + '/settlements', 201, stranger, { confirmed: true, selection: [{ expenseId: mixed.id, expectedRevision: 1 }] })
  const view = await json(outgoingPath + '/calculations', 200, stranger)
  assert.deepEqual(view.pairs.map(({peer, outgoing}) => [peer.id, outgoing]), [[recipient,5000]])
  assert.equal(JSON.stringify(view).includes(unrelated), false)
  assert.equal((await json(outgoingPath, 200, stranger)).room.canDelete, true)
  await post(outgoingPath + '/delete', 200, stranger)
  await json(outgoingPath + '/calculations', 404, unrelatedGuest)

  const discoveryGuest = await create()
  const candidates = []
  for (let index = 0; index < 21; index++) {
    const host = await create()
    const room = await createRoom(host, 'Перевірка сторінок ' + index)
    const id = room.room.id
    const { participantId } = await post('/__fixture', 200, discoveryGuest, {
      action: 'legacy-foreign-membership', room: id, id: discoveryGuest.guestId,
    })
    candidates.push({ id, host, participantId, room: room.room })
  }
  candidates.sort((a, b) => a.id.localeCompare(b.id))
  const tail = candidates.at(-1)
  for (let index = 0; index < 40; index++) {
    await post('/api/rooms/' + tail.id + '/expenses', 201, tail.host, {
      description: 'Є незавершена витрата ' + index, amount: 100, payerId: tail.room.participantId, consumerIds: [tail.participantId],
    })
  }
  for (const { id } of candidates) {
    const candidatePath = '/api/rooms/' + id
    const { room } = await json(candidatePath, 200, discoveryGuest)
    await post(candidatePath + '/membership', 200, discoveryGuest, {
      action: 'leave', actorVersion: room.membershipVersion, rosterVersion: room.rosterVersion,
    })
  }
  async function discovery(cursor = '') {
    const response = await expectResponse('/api/rooms/former' + cursor, 200,
      init(discoveryGuest, 'GET', undefined, { 'X-Test-Capacity': '1' }))
    const {attempts,covered,reads} = JSON.parse(response.headers.get('X-Test-Capacity'))
    const payload = await response.text()
    assert.ok(attempts>=2 && attempts<=3)
    assert.equal(covered,attempts)
    console.log('Former-room discovery sample (statements including session resolution, rows read, UTF-8 bytes):',
      [attempts,reads,Buffer.byteLength(payload)])
    return JSON.parse(payload)
  }
  const firstPage = await discovery()
  assert.deepEqual(firstPage, { rooms: [], nextAfter: candidates[19].id })
  const nextPage = await discovery('?after=' + firstPage.nextAfter)
  assert.deepEqual(nextPage, { rooms: [{ id: tail.id, name: tail.room.name, pending: true, participantCount: 1, finalized: false, canReturn: true, participantPreview: ['Мая'] }], nextAfter: null })
  console.log('Room lifecycle D1 integration passed: membership, ABA, sparse access, edit impact, privacy, physical deletion, and concurrent writes.')
}
