// Run on local Worker and disposable D1. Browser interception holds a capacity snapshot and an issuance receipt.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes this scenario.
async (page, financeHeaders, roomFixture) => {
  const { hold: holdResponse } = roomFixture(page, financeHeaders)
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = await Promise.all([1440, 390].map((width) => browser.newContext({
    viewport: { width, height: 850 }, reducedMotion: 'reduce',
  })))
  const [source, receiver] = await Promise.all(contexts.map((context) => context.newPage()))
  source.setDefaultTimeout(12_000)
  const access = '/api/profile-access'
  const session = '/api/session'
  const accessUrl = base + access
  const check = (ok, message) => { if (!ok) throw new Error(message) }
  const chooser = source.getByRole('dialog', { name: 'Доступ до профілю', exact: true })
  const connect = chooser.getByRole('button', { name: /^Підключити пристрій/ })
  const transfer = chooser.getByRole('button', { name: /^Перенести доступ/ })
  const enabledConnect = connect.and(source.locator(':enabled'))
  const wake = () => source.evaluate(() => {
    for (const type of ['focus', 'online']) globalThis.dispatchEvent(new globalThis.Event(type))
  })
  const visibility = (value) => source.evaluate((value) => {
    const doc = globalThis.document
    Object.defineProperty(doc, 'visibilityState', { configurable: true, value })
    doc.dispatchEvent(new globalThis.Event('visibilitychange'))
  }, value)
  async function request(tab, path, expected, method, data, guest) {
    const response = await tab.request.fetch(base + path, {
      method, data, headers: { Origin: base, ...(guest && { 'X-Expected-Guest-Id': guest }) },
    })
    check(response.status() === expected, path + ' returned ' + response.status())
    if (expected !== 204) return response.json()
  }

  let release = () => {}
  try {
    const { guestId } = await request(source, session, 201, 'POST')
    const { room } = await request(source, '/api/rooms', 201, 'POST', { name: 'Перевірка сесій', displayName: 'Мая' }, guestId)
    await source.goto(base + '/rooms/' + room.id)
    await visibility('visible')
    await source.getByRole('button', { name: 'Доступ до профілю', exact: true }).click()
    await enabledConnect.waitFor()

    let reads = 0
    let snapshotReady
    const ready = new Promise((resolve) => { snapshotReady = resolve })
    const hold = new Promise((resolve) => { release = resolve })
    await source.route(accessUrl, async (route) => {
      if (route.request().method() !== 'GET' || ++reads !== 1) return route.continue()
      const oldResponse = await route.fetch()
      snapshotReady((await oldResponse.json()).activeSessions)
      await hold
      await route.fulfill({ response: oldResponse }).catch(() => undefined)
    })
    await wake()
    check(await ready === 1, 'The held read captured the previous one-session state')
    await chooser.getByText('Перевіряємо активні сесії…', { exact: true }).waitFor()
    check(await connect.isDisabled() && await transfer.isEnabled() && reads === 1, 'Refresh disables connect and coalesces wake events')
    const link = await request(source, access, 201, 'POST', { purpose: 'connect' }, guestId)
    await request(receiver, access + '/redeem', 200, 'POST', {
      token: new globalThis.URL(link.url).hash.slice(1), receiver: { kind: 'anonymous' },
    })
    await visibility('hidden')
    await visibility('visible')
    await chooser.getByText('2/2 сесії', { exact: true }).waitFor()
    release()
    await source.unrouteAll({ behavior: 'wait' })
    check(reads === 2 && await connect.isDisabled(), 'A late read cannot replace the fresh two-session result')

    await source.emulateMedia({ reducedMotion: 'no-preference' })
    let writes = 0
    source.on('request', (request) => {
      if (request.url() === accessUrl && request.method() === 'POST') writes++
    })
    await transfer.focus()
    await transfer.evaluate((button) => {
      button.addEventListener('keydown', (event) => {
        if (event.key === 'Enter') globalThis.enterDuringClose = Boolean(button.closest('dialog.closing'))
      })
    })
    await source.keyboard.press('Escape')
    await source.keyboard.press('Enter')
    await chooser.waitFor({ state: 'hidden' })
    check(await source.evaluate(() => globalThis.enterDuringClose), 'Enter reached Transfer during exit')
    check(writes === 0, 'Dismissal cannot issue a transfer link')

    const opener = source.getByRole('button', { name: 'Доступ до профілю', exact: true })
    check(await opener.evaluate((button) => button === globalThis.document.activeElement), 'Dismissal restores focus')
    await opener.click()
    await chooser.getByText('2/2 сесії', { exact: true }).waitFor()
    const issuance = await holdResponse(source, access, { method: 'POST' })
    release = issuance.release
    await transfer.press('Enter')
    const transferQr = source.getByRole('dialog', { name: 'Перенесення доступу', exact: true })
    check(await issuance.received === 201, 'The Worker issued the link and its response is held')
    await source.keyboard.press('Escape')
    await source.keyboard.press('Enter')
    check(await transferQr.isVisible() && await transferQr.getByRole('button', { name: 'До способів доступу' }).isDisabled(),
      'Escape and repeated activation leave the pending link locked')
    release()
    await transferQr.locator('code').waitFor()
    await source.unrouteAll({ behavior: 'wait' })
    check(writes === 1, 'Reopening and confirming issues exactly one link')
    await request(receiver, session, 204, 'DELETE')
    await transferQr.getByRole('button', { name: 'До способів доступу', exact: true }).click()
    await enabledConnect.waitFor()
    check(await chooser.getByText('2/2 сесії', { exact: true }).count() === 0, 'Returning from QR refreshes capacity after the other browser signs out')

    await source.route(accessUrl, (route) => route.fulfill({ status: 503, json: { error: { code: 'service_unavailable' } } }))
    await wake()
    await chooser.getByRole('alert').filter({ hasText: 'Не вдалося перевірити активні сесії.' }).waitFor()
    check(await connect.isDisabled() && await transfer.isEnabled(), 'A failed verification cannot enable connect from stale data')
    await source.unroute(accessUrl)
    await chooser.getByRole('button', { name: 'Оновити стан сесій', exact: true }).click()
    await enabledConnect.waitFor()
    return { oneToTwo: true, twoToOne: true, coalesced: true, lateReadIgnored: true, transferAvailable: true, explicitRetry: true }
  } finally {
    release()
    await Promise.all(contexts.map((context) => context.close()))
  }
}
