// Run against a disposable Worker and D1 database.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const check = (value, message) => { if (!value) throw new Error(message) }
  const mark = (tab, message) => tab.locator('.notification[data-tone="error"]').filter({ hasText: message })
  const recovery = (tab) => tab.getByRole('region', { name: 'Стан відкриття сторінки' })
  const retry = (tab) => recovery(tab).getByRole('button', { name: 'Спробувати ще раз' })
  const alert = async (tab, message, destination = base + '/') => {
    await tab.waitForURL(destination)
    await mark(tab, message).waitFor()
    check(await tab.locator('dialog[open]').count() === 0 && await tab.locator('.notification').count() === 1,
      'Route failure leaves one notification and no open modal')
  }
  const fail = (route) => route.fulfill({ status: 503, json: { error: { code: 'service_unavailable' } } })
  const hold = async (tab, url) => {
    let unblock
    const gate = new Promise((release) => { unblock = release })
    const intercept = async (route) => { await gate; await route.continue().catch(() => undefined) }
    await tab.route(url, intercept)
    return unblock
  }
  async function observeLoading(tab) {
    await tab.addInitScript(() => {
      const { document, performance, MutationObserver } = globalThis
      const timeline = {}
      globalThis.loadingTimeline = timeline
      new MutationObserver(() => {
        if (document.querySelector('.room-skeleton, p.sr-only[role="status"]')) timeline.pending ??= performance.now()
        if (document.querySelector('.sheet-route-loading[open], .recovery-prompt[open] .route-loading-status')) {
          timeline.prompt ??= performance.now()
        }
      }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['open'] })
    })
  }
  const timeline = (tab) => tab.evaluate(() => globalThis.loadingTimeline)
  async function checkDelayed(tab, label) {
    const { pending, prompt } = await timeline(tab)
    check(prompt - pending >= 980, label + ' waits one second before showing the dialog')
  }

  for (const width of [320, 1440]) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' })
    const anon = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' })
    const releases = []
    const screenshot = async (tab, name) => {
      if (width !== 1440) return
      await tab.evaluate(async () => {
        const document = globalThis.document
        await document.fonts.ready
        await Promise.all([...document.images].map((image) => image.decode().catch(() => undefined)))
      })
      await tab.screenshot({ path: name + '-1440.png' })
    }
    try {
      const tab = await context.newPage()
      const anonymous = await anon.newPage()
      await Promise.all([observeLoading(tab), observeLoading(anonymous)])
      const origin = { Origin: base }
      const session = await tab.request.post(base + '/api/session', { headers: origin })
      const { guestId } = await session.json()
      const created = await tab.request.post(base + '/api/rooms', {
        headers: { ...origin, 'X-Expected-Guest-Id': guestId },
        data: { name: 'Карпати · службові стани', displayName: 'Мая' },
      })
      check(created.status() === 201, 'Fixture room can be created')
      const { room, invitationUrl } = await created.json()
      const roomPath = '/rooms/' + room.id
      const roomApi = base + '/api' + roomPath
      const overview = roomApi + '/expenses?include=active*'
      const roomRead = (url) => url.pathname === new globalThis.URL(roomApi).pathname || url.href.startsWith(roomApi + '/expenses?include=active')
      const roomUrl = base + roomPath
      releases.push(await hold(tab, base + '/api/session'))
      releases.push(await hold(tab, overview))
      await tab.goto(roomUrl)
      const loading = tab.getByRole('dialog', { name: 'Відкриваємо кімнату', exact: true })
      await loading.getByRole('status').filter({ hasText: 'Перевіряємо сесію' }).waitFor()
      await checkDelayed(tab, 'Room loading')
      await loading.evaluate((node) => { node.dataset.testSameDialog = 'true' })
      check(await tab.locator('[inert] .room-skeleton').count() === 1 &&
        await tab.getByText(room.name, { exact: true }).count() === 0, 'Only a neutral inert skeleton is visible before authorization')
      check(await loading.evaluate((node) => node.scrollWidth <= node.clientWidth), 'Loading prompt fits the viewport')
      await screenshot(tab, 'room-session-check')
      releases[0]()
      await loading.getByRole('status').filter({ hasText: 'Завантажуємо кімнату' }).waitFor()
      check(await loading.getAttribute('data-test-same-dialog') === 'true', 'The room steps share one native dialog')
      await screenshot(tab, 'room-loading')
      releases[1]()
      await loading.waitFor({ state: 'detached' })
      await tab.getByRole('heading', { name: 'Поки немає витрат' }).waitFor()
      await tab.unroute(base + '/api/session')
      await tab.unroute(roomApi)
      await tab.unroute(overview)
      await tab.reload()
      await tab.getByRole('heading', { name: room.name, exact: true }).waitFor()
      check((await timeline(tab)).prompt === undefined, 'A fast room reload never opens the dialog')

      await anonymous.goto(roomUrl)
      await alert(anonymous, 'Сесія більше не діє')
      check((await anonymous.request.get(base + '/api/session')).status() === 401, 'Opening a protected room never creates a guest')
      await screenshot(anonymous, 'room-session-error')
      await anonymous.request.post(base + '/api/session', { headers: origin })
      await anonymous.goto(roomUrl)
      await alert(anonymous, 'Кімната недоступна для цієї сесії')
      check(await anonymous.getByText(room.name, { exact: true }).count() === 0, 'A nonmember sees no private room name')
      await tab.unroute(roomApi)
      await tab.route(roomRead, fail)
      await tab.goto(roomUrl)
      await alert(tab, 'Сервіс поки недоступний')
      await tab.getByRole('heading', { name: 'Мої кімнати', exact: true }).waitFor()
      await screenshot(tab, 'room-service-error')
      await mark(tab, 'Сервіс поки недоступний').waitFor({ state: 'detached', timeout: 5000 })
      check(await recovery(tab).getByText('Сервіс поки недоступний.').isVisible(), 'Error auto-expiry keeps its route explanation')
      await screenshot(tab, 'room-recovery-after-toast')
      await tab.unroute(roomRead, fail)
      await retry(tab).click()
      await tab.waitForURL(roomUrl)
      await tab.getByRole('heading', { name: room.name, exact: true }).waitFor()
      const sessionApi = base + '/api/session'
      await tab.unroute(sessionApi)
      await tab.route(sessionApi, fail)
      await tab.goto(roomUrl)
      await alert(tab, 'Сервіс поки недоступний')
      check(await tab.locator('main .field-error').count() === 1 && await recovery(tab).getByRole('alert').count() === 0,
        'One landing explanation without a duplicate live announcement')
      await tab.getByRole('button', { name: 'Закрити сповіщення' }).press('Enter')
      await mark(tab, 'Сервіс поки недоступний').waitFor({ state: 'detached' })
      check(await retry(tab).isEnabled(), 'Dismissing the failed-session toast leaves a usable retry')
      await tab.unroute(sessionApi, fail)
      await retry(tab).click()
      await tab.waitForURL(roomUrl)
      await tab.getByRole('heading', { name: room.name, exact: true }).waitFor()
      await tab.goto(base + '/rooms/invalid')
      await alert(tab, 'Сторінку не знайдено')

      const previewApi = base + '/api/invitations/preview'
      await anonymous.route(sessionApi, fail)
      await anonymous.goto(invitationUrl)
      await alert(anonymous, 'Сервіс поки недоступний')
      check(await anonymous.locator('main .field-error').count() === 1 &&
        await anonymous.getByRole('button', { name: 'Спробувати ще раз' }).count() === 1,
      'A failed session read during invitation preview keeps one explanation and one retry')
      await anonymous.unroute(sessionApi, fail)
      await retry(anonymous).click()
      await anonymous.getByRole('heading', { name: 'Приєднатися до кімнати' }).waitFor()
      await anonymous.goto(base + '/')
      await anonymous.goto(invitationUrl)
      await anonymous.getByRole('heading', { name: 'Приєднатися до кімнати' }).waitFor()
      check((await timeline(anonymous)).prompt === undefined, 'Fast invitation preview never opens a loading dialog')
      await anonymous.goto(base + '/')
      releases.push(await hold(anonymous, previewApi))
      await anonymous.goto(invitationUrl)
      const invite = anonymous.getByRole('dialog', { name: 'Запрошення до кімнати', exact: true })
      await invite.getByRole('status').filter({ hasText: 'Шукаємо кімнату' }).waitFor()
      await checkDelayed(anonymous, 'Invitation preview')
      await screenshot(anonymous, 'invitation-loading')
      await invite.getByRole('button', { name: 'Скасувати' }).click()
      await anonymous.waitForURL(base + '/')
      releases[2]()
      check(await anonymous.locator('.notification').count() === 0, 'Cancelling a pending preview leaves no stale toast')
      await anonymous.unroute(previewApi)
      await anonymous.goto(base + '/join#bad')
      await alert(anonymous, 'Відкрий повне запрошення')
      await screenshot(anonymous, 'invitation-error')
      const privateUrl = base + '/recover#' + 'Z'.repeat(43)
      await anonymous.goto(privateUrl)
      await alert(anonymous, 'Це посилання недійсне')
      check((await timeline(anonymous)).prompt === undefined, 'Fast private-link error skips the loading dialog')
      check(await anonymous.getByRole('button', { name: 'Спробувати ще раз' }).count() === 0, 'An invalid private link is terminal')
      await screenshot(anonymous, 'profile-link-error')
      const releaseProfile = await hold(anonymous, base + '/api/profile-access/preview')
      releases.push(releaseProfile)
      await anonymous.goto(privateUrl)
      await anonymous.getByRole('dialog', { name: 'Доступ до профілю', exact: true }).waitFor()
      await checkDelayed(anonymous, 'Private-link preview')
      await screenshot(anonymous, 'profile-link-loading')
      releaseProfile()
      await alert(anonymous, 'Це посилання недійсне')

      await anonymous.goto(base + '/create')
      await anonymous.getByRole('textbox', { name: 'Назва кімнати' }).fill('Нова кімната')
      await anonymous.getByRole('textbox', { name: 'Як тебе називати?' }).fill('Мая')
      await anonymous.getByRole('button', { name: 'Створити кімнату', exact: true }).click()
      await anonymous.getByRole('heading', { name: 'Нова кімната', exact: true }).waitFor()
      check((await timeline(anonymous)).prompt === undefined, 'Fast creation opens the new room without a loading dialog')

      const received = await tab.request.post(base + '/api/profile-access', {
        headers: { ...origin, 'X-Expected-Guest-Id': guestId }, data: { purpose: 'connect' },
      })
      check(received.status() === 201, 'The Worker issues a short-lived private link')
      const { url: connectUrl } = await received.json()
      const receiverContext = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' })
      try {
        const receiver = await receiverContext.newPage()
        const privatePreview = base + '/api/profile-access/preview'
        let previewCalls = 0
        let redemptions = 0
        let previewUnavailable = true
        await receiver.route(privatePreview, (route) => {
          previewCalls++
          return previewUnavailable ? fail(route) : route.continue()
        })
        receiver.on('request', (request) => {
          if (request.url() === base + '/api/profile-access/redeem') redemptions++
        })

        await receiver.goto(connectUrl)
        await receiver.waitForURL(base + '/')
        await receiver.getByRole('link', { name: 'Створити кімнату' }).waitFor()
        check(await retry(receiver).count() === 1, 'Private preview retry survives the first anonymous session verification')
        const previewError = mark(receiver, 'Сервіс поки недоступний')
        await previewError.waitFor({ timeout: 3000 })
        // Headless Chromium may park the pointer on the full-width toast and pause expiry.
        await receiver.mouse.move(width / 2, 450)
        await previewError.waitFor({ state: 'detached', timeout: 5000 })
        check(await retry(receiver).count() === 1 && await retry(receiver).isEnabled(),
          'Private preview retry remains available after the toast expires')
        previewUnavailable = false
        const checkedPreview = receiver.waitForResponse((response) => response.url() === privatePreview && response.ok())
        await retry(receiver).click()
        await checkedPreview
        await receiver.getByRole('button', { name: 'Підтвердити підключення' }).waitFor()
        check(redemptions === 0, 'A fresh preview does not redeem the link before confirmation')
        await receiver.getByRole('button', { name: 'Скасувати' }).click()
        await receiver.waitForURL(base + '/')
        check(await retry(receiver).count() === 0, 'Cancelling the fresh preview leaves no private retry')

        previewUnavailable = true
        await receiverContext.addCookies(await anon.cookies(base))
        await receiver.goto(connectUrl)
        await receiver.getByRole('link', { name: 'Увійти до кімнати: Нова кімната' }).waitFor()
        const stalePrivateRetry = await retry(receiver).elementHandle()
        const callsBeforeSwitch = previewCalls
        await receiverContext.addCookies(await context.cookies(base))
        await receiver.evaluate(() => {
          globalThis.dispatchEvent(new globalThis.Event('offline'))
          globalThis.dispatchEvent(new globalThis.Event('online'))
        })
        await receiver.getByRole('link', { name: 'Увійти до кімнати: Карпати · службові стани' }).waitFor()
        await recovery(receiver).waitFor({ state: 'detached' })
        await stalePrivateRetry.evaluate((node) => node.click())
        check(receiver.url() === base + '/' && previewCalls === callsBeforeSwitch && redemptions === 0,
          'A verified receiver change discards the old private preview retry')

        await receiver.goto(connectUrl)
        await retry(receiver).waitFor()
        await receiver.evaluate(() => {
          globalThis.history.pushState(null, '', '/#my-rooms')
          globalThis.dispatchEvent(new globalThis.PopStateEvent('popstate'))
        })
        await recovery(receiver).waitFor({ state: 'detached' })
        check(redemptions === 0, 'Navigation discards private recovery without writing')

        await receiver.route(sessionApi, fail)
        await receiver.goto(connectUrl)
        await receiver.waitForURL(base + '/')
        await previewError.waitFor({ timeout: 3000 })
        // Headless Chromium may park the pointer on the full-width toast and pause expiry.
        await receiver.mouse.move(width / 2, 450)
        await previewError.waitFor({ state: 'detached', timeout: 5000 })
        check(await recovery(receiver).getByText(/Відкрий початкове приватне посилання/).isVisible() &&
          await retry(receiver).count() === 0 && redemptions === 0,
        'Unverified receiver keeps durable guidance and no private retry or redemption')
      } finally { await receiverContext.close() }

      let oldRoomReads = 0
      await tab.route(roomRead, (route) => { oldRoomReads++; return fail(route) })
      await tab.goto(roomUrl)
      await alert(tab, 'Сервіс поки недоступний')
      const oldRetry = await retry(tab).elementHandle()
      const readsAtHandoff = oldRoomReads
      await context.addCookies(await anon.cookies(base))
      await tab.bringToFront()
      await tab.evaluate(() => {
        globalThis.dispatchEvent(new globalThis.Event('offline'))
        globalThis.dispatchEvent(new globalThis.Event('online'))
      })
      await tab.getByRole('link', { name: 'Увійти до кімнати: Нова кімната' }).waitFor()
      await recovery(tab).waitFor({ state: 'detached' })
      await oldRetry.evaluate((node) => node.click())
      check(tab.url() === base + '/' && oldRoomReads === readsAtHandoff, 'Verified guest change discards the old retry and keeps landing')
      await tab.goto(base + '/#loading')
      await tab.getByRole('dialog', { name: 'Відкриваємо кімнату' }).waitFor()
      await checkDelayed(tab, 'Demo loading')
      await tab.goto(base + '/#error')
      await alert(tab, 'Не вдалося відкрити кімнату', base + '/#home')
    } finally {
      releases.forEach((release) => release())
      await Promise.all([context.close(), anon.close()])
    }
  }
  return 'PASS: delayed routes, durable recovery after expiry and dismissal, verified guest switch, cancellation and error handoffs at 320/1440 px'
}
