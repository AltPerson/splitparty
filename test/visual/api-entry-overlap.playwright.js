// A receipt from a previous screen must not answer the current form's membership check.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders, roomFixture) => {
  const { base, api, check, role, newTab, createSession, waitForRequestStage, close } = roomFixture(page, financeHeaders)
  const rooms = base + '/api/rooms'
  const join = base + '/api/invitations/join'
  const attempts = []

  async function createRoom(tab, name) {
    const response = await api(tab, '/api/rooms', 'POST', { name, displayName: 'Іра' })
    check(response.status() === 201, 'Created the parallel room')
    return response.json()
  }

  async function openJoin(tab, code, name) {
    await role(tab, 'textbox', 'Є код кімнати?').fill(code)
    await role(tab, 'button', 'Приєднатися до кімнати').click()
    await role(tab, 'textbox', 'Як тебе називати?').fill(name)
    return role(tab, 'button', 'Приєднатися')
  }

  async function holdJoin(tab) {
    const held = Promise.withResolvers()
    await tab.route(join, route => held.resolve(route), { times: 1 })
    return stage => waitForRequestStage(held.promise, stage)
  }

  async function holdMembershipReads(tab) {
    // Keep interception active while cancellation and the replacement GET overlap.
    const pendingRead = Promise.withResolvers()
    const replacement = Promise.withResolvers()
    const reads = [pendingRead, replacement]
    await tab.route(rooms, route => {
      const next = reads.shift()
      if (next) next.resolve(route)
      else return route.continue()
    })
    return { pendingRead, replacement }
  }

  async function checkOverlap(first, second, action, name) {
    const tab = await newTab()
    const actor = await createSession(tab)
    const creating = action === 'create'
    const counts = { joins: 0, creates: 0, expectedJoins: creating ? 1 : 2 }
    attempts.push(counts)
    tab.on('request', request => {
      if (request.method() !== 'POST') return
      if (request.url() === join) counts.joins++
      if (request.url() === rooms) counts.creates++
    })

    const initial = tab.waitForResponse(rooms)
    await tab.goto(base)
    const initialList = await initial
    check(initialList.ok() && (await initialList.json()).rooms.length === 0, 'Cached the empty membership list')
    const firstSubmit = await openJoin(tab, first.joinCode, name)
    const pendingJoin = await holdJoin(tab)
    await firstSubmit.click()
    const late = await pendingJoin('Missing first Join')
    await tab.goBack()
    await tab.waitForURL(base + '/')
    await tab.getByRole('dialog').waitFor({ state: 'hidden' })

    // The newer form must discover this room via GET, without seeing its receipt.
    let target, submit
    if (creating) {
      await role(tab, 'link', 'Створити кімнату').click()
      await role(tab, 'textbox', 'Назва кімнати').fill('Чернетка')
      await role(tab, 'textbox', 'Як тебе називати?').fill('Іра')
      submit = role(tab, 'button', 'Створити кімнату')
      target = (await createRoom(tab, 'Інша вкладка')).room
    } else {
      target = second.room
      submit = await openJoin(tab, second.joinCode, name)
    }
    const { pendingRead, replacement } = await holdMembershipReads(tab)
    const pendingWrite = creating ? null : await holdJoin(tab)
    await submit.click()
    if (pendingWrite) {
      const write = await pendingWrite('Missing second Join')
      const response = await write.fetch()
      check(response.status() === 201 && (await response.json()).roomId === target.id, 'Committed the second Join')
      await write.abort()
    }
    const held = await waitForRequestStage(pendingRead.promise, 'Missing current membership check')
    const before = await held.fetch()
    check(held.request().method() === 'GET' && held.request().headers()['x-expected-guest-id'] === actor &&
      (await before.json()).rooms.some(room => room.id === target.id), 'The held GET already contains the target')

    const receipt = await late.fetch()
    check(receipt.status() === 201 && (await receipt.json()).roomId === first.room.id, 'Committed the first Join last')
    await late.fulfill({ response: receipt })
    const fresh = await waitForRequestStage(replacement.promise, 'No replacement GET after the first Join')
    check(counts.creates === 0, 'A late Join cannot authorize a speculative Create POST')
    check(fresh.request().method() === 'GET' && fresh.request().headers()['x-expected-guest-id'] === actor,
      'The replacement is a read for the same guest')
    await held.fulfill({ response: before })
    check(await submit.isDisabled(), 'The old empty list cannot authorize another write')

    if (action === 'failed refresh') {
      await fresh.fulfill({ status: 400, json: { error: { code: 'invalid_request' } } })
      const retry = role(tab, 'button', 'Перевірити мої кімнати')
      await retry.waitFor()
      check(await submit.isDisabled(), 'Failed refresh permits only a read')
      const retryRead = tab.waitForResponse(rooms)
      await retry.click()
      const result = await retryRead
      check(result.request().method() === 'GET' && result.ok() &&
        (await result.json()).rooms.some(room => room.id === target.id), 'Retry reads the committed room')
    } else {
      const result = await fresh.fetch()
      const list = (await result.json()).rooms
      check(result.ok() && list.some(room => room.id === first.room.id) && list.some(room => room.id === target.id),
        'The replacement includes both commits')
      await fresh.fulfill({ response: result })
    }
    const link = role(tab, 'link', 'Відкрити кімнату · ' + target.name)
    await link.waitFor()
    await submit.and(tab.locator('button:not([aria-busy])')).waitFor()
    check(await link.getAttribute('href') === '/rooms/' + target.id && await submit.isDisabled(),
      'The newer form offers the committed room and stays locked')
  }

  try {
    const owner = await newTab()
    const other = await newTab()
    await createSession(owner)
    await createSession(other)
    const first = await createRoom(owner, 'Вечір')
    const second = await createRoom(other, 'Подорож')
    await checkOverlap(first, second, 'join', 'Мая')
    await checkOverlap(first, second, 'create', 'Оля')
    await checkOverlap(first, second, 'failed refresh', 'Ніна')
  } finally {
    await close()
  }
  for (const { joins, creates, expectedJoins } of attempts) {
    check(joins === expectedJoins && creates === 0, 'No replay or speculative Create through context closure')
  }
}
