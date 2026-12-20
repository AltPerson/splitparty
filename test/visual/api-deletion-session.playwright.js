// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders, roomFixture) => {
  const { base, api, newTab, createSession, role, openRoomDialog, close } = roomFixture(page, financeHeaders)
  const remove = 'Видалити кімнату'
  const name = 'Кімната організатора'
  const session = base + '/api/session'

  async function refresh(tab, cookies) {
    if (cookies) {
      await tab.context().clearCookies()
      await tab.context().addCookies(cookies)
    } else {
      await tab.route(session, route => route.fulfill({ status: 503, json: { error: { code: 'session_failed' } } }), { times: 1 })
    }
    const response = tab.waitForResponse(session)
    await tab.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('focus')))
    if ((await response).status() !== (cookies ? 200 : 503)) throw new Error('Unexpected session result')
  }

  async function checkReturn(owner, replacement, endpoint, phase) {
    const tab = await newTab({ storageState: owner })
    const release = Promise.withResolvers()
    const methods = []
    await tab.route(endpoint, async route => {
      methods.push(route.request().method())
      if (route.request().method() === 'GET') return route.fulfill({ json: { state: 'available' } })
      if (phase === 'pending' && methods.length === 1) {
        await release.promise
        if (!replacement) return route.fulfill({ status: 409, json: { error: { code: 'identity_changed' } } })
      }
      await route.fulfill({ status: 503, json: { error: { code: 'room_operation_failed' } } })
    })
    try {
      await tab.goto(base)
      const dialog = await openRoomDialog(tab, remove)
      const submit = role(dialog, 'button', remove)
      const status = role(dialog, 'button', 'Перевірити стан')
      if (phase !== 'prompt') {
        const sent = tab.waitForRequest(endpoint)
        await submit.click()
        await sent
        if (phase === 'unknown') await status.waitFor()
      }

      await refresh(tab, replacement)
      await dialog.waitFor({ state: 'detached' })
      if (replacement) await role(tab, 'link', 'Створити кімнату').waitFor()
      else await role(tab, 'button', 'Спробувати ще раз').waitFor()
      if (await tab.getByText(name).count() || await tab.locator('.lifecycle-delete').count()) throw new Error('Old target leaked')

      await refresh(tab, owner.cookies)
      await tab.locator('main .membership-enter').waitFor()
      if (await dialog.count()) throw new Error('Session refresh revived deletion')
      await openRoomDialog(tab, remove)
      if (phase === 'prompt') {
        await role(dialog, 'button', 'Скасувати').click()
        await dialog.waitFor({ state: 'detached' })
        if (methods.length) throw new Error('Prompt sent a request')
        return
      }
      if (phase === 'pending') {
        await dialog.locator('button[aria-busy="true"]:disabled').waitFor()
        await submit.evaluate(button => button.click())
        await tab.keyboard.press('Enter')
        const delivered = tab.waitForResponse(endpoint)
        release.resolve()
        await (await delivered).finished()
      }
      await status.waitFor()
      if (!await tab.locator('main .membership-enter').count()) throw new Error('A lost its verified room')
      if (methods.join() !== 'POST' || await submit.count()) throw new Error('Lost recovery or replayed deletion')
      await status.click()
      await submit.waitFor()
      if (methods.join() !== 'POST,GET') throw new Error('Expected a status read')
      await submit.click()
      await status.waitFor()
      if (methods.join() !== 'POST,GET,POST') throw new Error('Expected one explicit reconfirmation')
    } finally {
      release.resolve()
    }
  }

  async function checkLateSuccess(owner, other, endpoint) {
    const tab = await newTab({ storageState: owner })
    const release = Promise.withResolvers()
    const methods = []
    await tab.route(endpoint, async route => {
      methods.push(route.request().method())
      await release.promise
      await route.fulfill({ json: { purgePending: false } })
    })
    try {
      await tab.goto(base)
      const dialog = await openRoomDialog(tab, remove)
      const sent = tab.waitForRequest(endpoint)
      await role(dialog, 'button', remove).click()
      await sent
      await refresh(tab, await other.context().cookies())
      await dialog.waitFor({ state: 'detached' })
      await tab.getByText('Інша кімната', { exact: true }).waitFor()
      await openRoomDialog(tab, remove)
      const delivered = tab.waitForResponse(endpoint)
      release.resolve()
      await (await delivered).finished()
      await role(dialog, 'button', 'Скасувати').click()
      await dialog.waitFor({ state: 'detached' })
      await tab.getByText('Інша кімната', { exact: true }).waitFor()
      if (methods.join() !== 'POST' || await tab.getByText(name).count()) throw new Error('Late success leaked to B')
    } finally {
      release.resolve()
    }
  }

  try {
    const owner = await newTab()
    const other = await newTab()
    await createSession(owner)
    await createSession(other)
    const created = await api(owner, '/api/rooms', 'POST', { name, displayName: 'Влад' })
    if (created.status() !== 201) throw new Error('Could not seed owned room')
    const { room } = await created.json()
    const state = await owner.context().storageState()
    const endpoint = base + '/api/rooms/' + room.id + '/delete'
    for (const replacement of [await other.context().cookies(), undefined]) {
      for (const phase of ['prompt', 'pending', 'unknown']) {
        await checkReturn(state, replacement, endpoint, phase)
      }
    }
    const second = await api(other, '/api/rooms', 'POST', { name: 'Інша кімната', displayName: 'Іра' })
    if (second.status() !== 201) throw new Error('Could not seed second room')
    await checkLateSuccess(state, other, endpoint)
  } finally {
    await close()
  }
}
