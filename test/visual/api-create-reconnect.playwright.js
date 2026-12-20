// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders, roomFixture) => {
  const { base, role, newTab, createSession, waitForRequestStage, close } = roomFixture(page, financeHeaders)
  const rooms = base + '/api/rooms'
  const create = 'Створити кімнату'
  const attempts = []

  async function disconnect(tab, submit, boundary, actor, attempt) {
    const context = tab.context()
    // Drop every create POST. Only the first preflight GET is controlled.
    await tab.route(rooms, route => {
      if (route.request().method() !== 'POST') return route.continue()
      attempt.writes++
      if (route.request().headers()['x-expected-guest-id'] !== actor) attempt.wrongGuest = true
      return route.abort()
    })
    const held = Promise.withResolvers()
    await tab.route(rooms, route => held.resolve(route), { times: 1 })
    await submit.click()
    const read = await waitForRequestStage(held.promise, 'Missing create membership GET')
    if (read.request().method() !== 'GET') throw new Error('Create skipped preflight')
    const response = await read.fetch()
    if (!response.ok() || (await response.json()).rooms.length) throw new Error('Expected an empty membership list')
    await context.setOffline(true)
    await tab.waitForFunction(() => !globalThis.navigator.onLine)
    const failed = tab.waitForEvent('requestfailed', request =>
      request.url() === rooms && request.method() === (boundary === 'read' ? 'GET' : 'POST'))
    if (boundary === 'read') await read.abort()
    else await read.fulfill({ response })
    await failed
  }

  async function checkDisconnect(boundary, exit) {
    const tab = await newTab()
    const context = tab.context()
    let guest = await createSession(tab)
    await tab.goto(base)
    await role(tab, 'link', create).click()
    const dialog = role(tab, 'dialog', create)
    const submit = role(dialog, 'button', create)
    await role(dialog, 'textbox', 'Назва кімнати').fill('Чернетка')
    await role(dialog, 'textbox', 'Як тебе називати?').fill('Мая')

    const attempt = { writes: 0, wrongGuest: false }
    await disconnect(tab, submit, boundary, guest, attempt)
    const beforeReconnect = boundary === 'write' ? 1 : 0
    if (attempt.writes !== beforeReconnect) throw new Error('Unexpected POST count before reconnect')
    if (await submit.getAttribute('aria-busy') !== 'true' || !await submit.isDisabled()) throw new Error('Lost the lock while offline')

    if (exit === 'back') {
      await tab.goBack()
      await dialog.waitFor({ state: 'detached' })
    } else if (exit === 'switch') {
      const other = await newTab()
      guest = await createSession(other)
      await context.clearCookies()
      await context.addCookies(await other.context().cookies())
    }
    const list = tab.waitForResponse(response => response.url() === rooms && response.request().method() === 'GET' &&
      response.request().headers()['x-expected-guest-id'] === guest)
    const refreshed = tab.waitForResponse(base + '/api/session')
    await context.setOffline(false)
    const [session, membership] = await Promise.all([refreshed, list])
    if ((await session.json()).guestId !== guest || !membership.ok() || (await membership.json()).rooms.length) {
      throw new Error('Guest refresh failed')
    }
    if (exit === 'switch') {
      await dialog.getByText(/Сесія змінилася/).waitFor()
      await submit.and(dialog.locator('button:not([aria-busy])')).waitFor()
      if (!await submit.isDisabled()) throw new Error('Replacement guest can submit the old draft')
    } else if (exit === 'back') {
      await role(tab, 'link', create).waitFor()
    } else {
      await dialog.getByText(/Кімнати немає/).waitFor()
    }
    // Only an interrupted read may resume the original submit, while its guest and form still match.
    const expected = boundary === 'read' && exit === 'stay' ? 1 : beforeReconnect
    attempts.push({ attempt, expected, boundary, exit })
  }

  try {
    for (const boundary of ['read', 'write']) {
      for (const exit of ['stay', 'back', 'switch']) await checkDisconnect(boundary, exit)
    }
  } finally {
    await close()
  }
  // Include late requests even when Back has already removed the form.
  for (const { attempt, expected, boundary, exit } of attempts) {
    if (attempt.wrongGuest || attempt.writes !== expected) throw new Error(`Unexpected POST after ${boundary} / ${exit}`)
  }
}
