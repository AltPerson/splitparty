// Run on local Worker and disposable D1. Browser interception delays reads only.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes this scenario.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = await Promise.all([1440, 390].map((width) => browser.newContext({
    viewport: { width, height: 850 }, reducedMotion: 'reduce',
  })))
  const [source, receiver] = await Promise.all(contexts.map((context) => context.newPage()))
  source.setDefaultTimeout(12_000)
  const access = '/api/profile-access'
  const session = '/api/session'
  const readPath = base + access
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
    await source.route(readPath, async (route) => {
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

    await transfer.click()
    const transferQr = source.getByRole('dialog', { name: 'Перенесення доступу', exact: true })
    await transferQr.locator('code').waitFor()
    await request(receiver, session, 204, 'DELETE')
    await transferQr.getByRole('button', { name: 'До способів доступу', exact: true }).click()
    await enabledConnect.waitFor()
    check(await chooser.getByText('2/2 сесії', { exact: true }).count() === 0, 'Returning from QR refreshes capacity after the other browser signs out')

    await source.route(readPath, (route) => route.fulfill({ status: 503, json: { error: { code: 'service_unavailable' } } }))
    await wake()
    await chooser.getByRole('alert').filter({ hasText: 'Не вдалося перевірити активні сесії.' }).waitFor()
    check(await connect.isDisabled() && await transfer.isEnabled(), 'A failed verification cannot enable connect from stale data')
    await source.unroute(readPath)
    await chooser.getByRole('button', { name: 'Оновити стан сесій', exact: true }).click()
    await enabledConnect.waitFor()
    return { oneToTwo: true, twoToOne: true, coalesced: true, lateReadIgnored: true, transferAvailable: true, explicitRetry: true }
  } finally {
    release()
    await Promise.all(contexts.map((context) => context.close()))
  }
}
