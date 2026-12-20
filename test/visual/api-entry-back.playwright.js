// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders, roomFixture) => {
  const { base, api, check, role, newTab, createSession, waitForRequestStage, close } = roomFixture(page, financeHeaders)
  const rooms = base + '/api/rooms'
  const invitations = base + '/api/invitations/'
  const writes = []

  try {
    const owner = await newTab()
    const guest = await newTab()
    await createSession(owner)
    const actor = await createSession(guest)
    const created = await api(owner, '/api/rooms', 'POST', { name: 'Вечір', displayName: 'Іра' })
    check(created.status() === 201, 'Created the room')
    const { room, joinCode } = await created.json()
    const enter = role(guest, 'link', 'Увійти до кімнати: ' + room.name)
    guest.on('request', request => {
      if (request.method() === 'POST' && [invitations + 'join', invitations + 'restore'].includes(request.url())) {
        writes.push(request.url())
      }
    })

    async function submitAndLeave(action) {
      const endpoint = invitations + action
      const joining = action === 'join'
      // On restore, leave the first empty GET in flight across the commit.
      const initial = Promise.withResolvers()
      let heldRead
      if (!joining) await guest.route(rooms, route => {
        if (heldRead) return route.continue()
        heldRead = route
        initial.resolve(route)
      })
      const ready = joining ? guest.waitForResponse(rooms) : waitForRequestStage(initial.promise, 'Missing initial GET')
      await guest.goto(base)
      const first = await ready
      const before = joining ? first : await first.fetch()
      check(before.ok() && !(await before.json()).rooms.length, 'Started without an active membership')
      await role(guest, 'textbox', 'Є код кімнати?').fill(joinCode)
      await role(guest, 'button', 'Приєднатися до кімнати').click()
      if (joining) await role(guest, 'textbox', 'Як тебе називати?').fill('Мая')

      // Hold the POST before the Worker sees it. Back cannot observe the new membership yet.
      const held = Promise.withResolvers()
      await guest.route(endpoint, route => held.resolve(route), { times: 1 })
      await role(guest, 'button', joining ? 'Приєднатися' : 'Повернутися як Мая').click()
      const route = await waitForRequestStage(held.promise, 'Missing ' + action + ' POST')
      check(route.request().headers()['x-expected-guest-id'] === actor, 'Sent the original guest ID')
      await guest.goBack()
      await guest.waitForURL(base + '/')
      await guest.getByRole('dialog').waitFor({ state: 'hidden' })
      check(!await enter.count(), 'Back did not show the room before commit')

      const response = await route.fetch()
      const receipt = await response.json()
      check(response.status() === (joining ? 201 : 200) && receipt.roomId === room.id, 'Committed ' + action)
      const freshList = guest.waitForResponse(reply => reply.url() === rooms && reply.request() !== heldRead?.request())
      const [after] = await Promise.all([freshList, route.fulfill({ response })])
      if (heldRead) await heldRead.fulfill({ response: before })
      check(after.ok() && after.request().headers()['x-expected-guest-id'] === actor, 'Refreshed the submitting guest')
      const list = (await after.json()).rooms
      check(list.length === 1 && list[0].id === room.id && list[0].participantId === receipt.participantId,
        'The refreshed list matches the committed membership')
      await enter.waitFor()
      check(guest.url() === base + '/' && await enter.getAttribute('href') === '/rooms/' + room.id,
        'Home shows the room without redirecting the guest')
      return receipt.participantId
    }

    const participant = await submitAndLeave('join')
    const path = '/api/rooms/' + room.id
    const { room: current } = await (await api(guest, path)).json()
    const left = await api(guest, path + '/membership', 'POST', {
      action: 'leave', actorVersion: current.membershipVersion, rosterVersion: current.rosterVersion,
    })
    check(left.ok(), 'Left the room before testing restore')
    check(await submitAndLeave('restore') === participant, 'Restored the original participant')
  } finally {
    await close()
  }

  check(writes.length === 2 && writes[0] === invitations + 'join' && writes[1] === invitations + 'restore',
    'Only the two explicit actions submitted a write')
}
