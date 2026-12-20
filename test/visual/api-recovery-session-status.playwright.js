// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const context = await page.context().browser().newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
  const other = await page.context().browser().newContext()
  const source = await context.newPage()
  context.setDefaultTimeout(12_000)
  const check = (condition, message, caller = check) => {
    if (condition) return
    const error = new Error(message)
    Error.captureStackTrace(error, caller)
    throw error
  }
  const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true })
  const statusPath = '/api/session/status'
  const held = new Map()
  const statusRequests = []
  const inFlight = new Set()
  let maxInFlight = 0
  let next = 'real'
  const forbidden = []
  const delay = () => source.waitForTimeout(100)
  async function waitForCount(count) {
    for (let tries = 0; statusRequests.length < count && tries < 30; tries++) await delay()
    check(statusRequests.length === count, 'Expected ' + count + ' status requests, got ' + statusRequests.length, waitForCount)
  }
  async function session() { return source.request.get(base + '/api/session') }
  async function closeTransfer(dialog) {
    await role(dialog, 'button', 'Закрити вікно').click()
    await dialog.waitFor({ state: 'hidden' })
  }
  try {
    const headers = { Origin: base }
    const identity = await (await source.request.post(base + '/api/session', { headers })).json()
    const { room } = await (await source.request.post(base + '/api/rooms', {
      headers, data: { name: 'Сеанс перенесення', displayName: 'Мая' },
    })).json()
    // Leave room to exercise every backoff under the virtual clock. Real expiry is covered by the QR scenario.
    await source.clock.install({ time: new Date(Date.now() - 60_000) })
    const isOverview = request => request.method() === 'GET' && request.url().startsWith(base + '/api/rooms/' + room.id + '/expenses?include=active')
    // Finish the initial subscription read before advancing virtual time through the QR backoff.
    // Otherwise its own timeout and retry look like an extra wake-triggered overview request.
    const subscribed = source.waitForResponse(response => isOverview(response.request()) &&
      new globalThis.URL(response.url()).searchParams.has('since') && response.ok())
    await source.goto(base + '/rooms/' + room.id)
    const snapshot = await subscribed
    check(await snapshot.finished() === null, 'Initial subscription read completes')
    await role(source, 'heading', 'Сеанс перенесення').waitFor()
    let overviewReads = 0
    source.on('request', (request) => {
      if (isOverview(request)) overviewReads++
      const path = new globalThis.URL(request.url()).pathname
      if (path === '/api/session' && request.method() !== 'GET' || path === '/api/profile-access/redeem') forbidden.push(path)
      if (path === statusPath) {
        inFlight.add(request)
        maxInFlight = Math.max(maxInFlight, inFlight.size)
      }
    })
    source.on('requestfinished', (request) => inFlight.delete(request))
    source.on('requestfailed', (request) => inFlight.delete(request))
    await source.route(base + statusPath, async (route) => {
      const mode = next
      next = 'real'
      const request = route.request()
      statusRequests.push({ mode, verb: request.method(), guest: request.headers()['x-expected-guest-id'], body: request.postData() })
      try {
        if (mode === 'held') {
          const signal = Promise.withResolvers()
          held.set(statusRequests.length, signal)
          const response = await signal.promise
          await route.fulfill({ status: response, json: { error: {
            code: response === 401 ? 'session_required' : 'identity_changed',
          } } })
        } else if (mode === '429') {
          await route.fulfill({ status: 429, headers: { 'Retry-After': '12' }, json: { error: { code: 'throttled' } } })
        } else if (mode === '503') {
          await route.fulfill({ status: 503, json: { error: { code: 'identity_operation_failed' } } })
        } else if (mode === 'invalid') {
          await route.fulfill({ status: 200, json: { guestId: 'invalid' } })
        } else if (mode === 'abort') await route.abort()
        else await route.continue()
      } catch {
        // The browser may have canceled an obsolete held status request.
      }
    })

    const transfer = role(source, 'button', 'Доступ до профілю')
    await transfer.click()
    const modes = role(source, 'dialog', 'Доступ до профілю')
    const dialog = role(source, 'dialog', 'Перенесення доступу')
    const issue = role(modes, 'button', /^Перенести доступ/)
    const qr = role(dialog, 'img', 'QR-код перенесення доступу')
    const failure = dialog.getByRole('status').filter({ hasText: 'Не вдалося перевірити посилання' })
    await delay()
    check(statusRequests.length === 0, 'Unissued dialog has no polling')
    next = '503'
    await issue.click()
    await qr.waitFor().catch(async () => {
      throw new Error('Private QR did not render. ' + JSON.stringify({
        path: new globalThis.URL(source.url()).pathname,
        headings: await source.getByRole('heading').allTextContents(),
        requests: statusRequests.length,
      }))
    })
    await failure.waitFor()
    await waitForCount(1)
    // Wall time spent waiting for the runner must not advance the backoff under test.
    await source.clock.pauseAt(new Date(await source.evaluate(() => Date.now() + 1000)))
    const readsBeforeWake = overviewReads
    const wakeBurst = () => source.evaluate(() => {
      for (const event of ['focus', 'online', 'pageshow', 'focus']) globalThis.dispatchEvent(new globalThis.Event(event))
    })
    await wakeBurst()
    await source.clock.runFor(3000) // Plus the first second advanced by pauseAt.
    check(statusRequests.length === 1 && await qr.isVisible(), 'Focus cannot bypass transient backoff')
    next = '429'
    await source.clock.runFor(1500)
    await waitForCount(2)
    await failure.waitFor()
    await wakeBurst()
    await source.clock.runFor(10_500)
    check(statusRequests.length === 2, 'Focus cannot bypass Retry-After')
    next = 'invalid'
    await source.clock.runFor(2000)
    await waitForCount(3)
    await failure.waitFor()
    check(await qr.isVisible(), 'A malformed success does not clear credentials')
    next = 'abort'
    await source.clock.runFor(21_000)
    await waitForCount(4)
    await failure.waitFor()
    const recoveredRead = source.waitForResponse(response => response.url() === base + statusPath && response.status() === 200)
    await source.clock.runFor(31_000)
    await recoveredRead
    await failure.waitFor({ state: 'hidden' })
    await waitForCount(5)
    await context.setOffline(true)
    await source.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('offline')))
    await source.clock.runFor(7000)
    check(statusRequests.length === 5, 'Offline pauses polling')

    async function changeVisibility(visible) {
      await source.evaluate((current) => {
        Object.defineProperty(globalThis.document, 'visibilityState', { configurable: true, value: current ? 'visible' : 'hidden' })
        globalThis.document.dispatchEvent(new globalThis.Event('visibilitychange'))
      }, visible)
    }
    await changeVisibility(false)
    await context.setOffline(false)
    await source.clock.runFor(12_000)
    check(statusRequests.length === 5, 'Hidden document pauses polling')
    next = 'held'
    await source.clock.resume()
    await changeVisibility(true)
    await waitForCount(6)
    await wakeBurst()
    await source.clock.runFor(7_000)
    check(statusRequests.length === 6, 'Wake events coalesce while a request is held')
    check(overviewReads === readsBeforeWake, 'Wake must not refresh the room while the transfer QR is visible')
    await closeTransfer(dialog)
    held.get(6)?.resolve(401)
    await source.clock.runFor(10_000)
    check(statusRequests.length === 6 && (await session()).status() === 200 && source.url().endsWith('/' + room.id),
      'Late 401 after dismiss does not clear the session or navigate')

    const resumed = source.waitForResponse(response => isOverview(response.request()) && response.ok())
    await wakeBurst()
    await source.clock.runFor(100)
    await resumed

    check(!forbidden.length && statusRequests.every(({ verb, guest, body }) =>
      verb === 'GET' && guest === identity.guestId && body === null), 'Polling uses only expected-guest GET without a body')
    check(maxInFlight === 1, 'Only one status request in flight')
    return { statusRequests: statusRequests.length, sessionWrites: forbidden.length, maxInFlight,
      backoff: true, hidden: true, offline: true, staleAfterDismiss: true }
  } finally {
    for (const item of held.values()) item.resolve(401)
    await Promise.all([context.close(), other.close()])
  }
}
