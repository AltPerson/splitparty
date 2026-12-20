// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner
async (page) => {
  const origin = new globalThis.URL(page.url()).origin
  const context = await page.context().browser().newContext({ locale: 'uk-UA' })
  const tab = await context.newPage()
  const token = 'NavProbe'.repeat(5) + 'xyz'
  const id = '56c780fb-7d23-4b7f-8983-cd4f011da698'
  const calls = []
  let exposed = false
  const inspect = value => { if (value.includes(token)) exposed = true }
  context.on('request', request => {
    const { pathname, search } = new globalThis.URL(request.url())
    if (request.isNavigationRequest()) calls.length = 0
    inspect(pathname + search + JSON.stringify(request.headers()))
    if (pathname.startsWith('/api/')) calls.push({
      pathname, method: request.method(), activity: request.headers()['x-session-activity'],
    })
  })
  tab.on('console', message => inspect(message.text()))
  tab.on('pageerror', error => inspect(error.message))
  await context.addInitScript(() => {
    const states = []
    globalThis.recordedStates = states
    for (const method of ['pushState', 'replaceState']) {
      const original = globalThis.history[method].bind(globalThis.history)
      globalThis.history[method] = (state, ...args) => {
        states.push(state)
        return original(state, ...args)
      }
    }
  })
  function check(value, message) {
    if (value) return
    const error = new Error(message)
    Error.captureStackTrace(error, check)
    throw error
  }
  async function open(path) {
    const response = await tab.goto(origin + path)
    check(response.status() === 200, 'Expected an SPA document')
    return response
  }
  async function checkPrivateState() {
    inspect(await tab.evaluate(() => JSON.stringify([globalThis.recordedStates, globalThis.history.state,
      globalThis.sessionStorage, globalThis.localStorage])))
    check(!exposed, 'Fragment escaped into history data, storage, diagnostics or a request URL/header')
  }
  try {
    for (const path of ['/JOIN', '/join/', '/RECOVER', '/connect/', '/create/', '/rooms/' + id + '/',
      '/rooms/not-an-id', '/rooms/not-an-id/settlements', '/rooms/' + id + '/settlements/', '/unrecognized']) {
      await open(path + '#' + token)
      await tab.locator('.notification[data-tone="error"]').filter({ hasText: 'Сторінку не знайдено' }).waitFor()
      await tab.waitForURL(origin + '/')
      check(calls.filter(call => call.pathname === '/api/session' && call.activity === 'explicit').length === 1,
        'Unknown paths start one active document read')
      check(calls.every(call => call.method === 'GET' && !call.pathname.includes(id)), 'Unknown route invoked a live action')
      await checkPrivateState()
    }

    // Local assets canonicalize this direct request. A history traversal has no server redirect.
    const encoded = '/rooms/%35' + id.slice(1)
    const document = await open(encoded)
    check(document.request().redirectedFrom() && new globalThis.URL(document.url()).pathname === '/rooms/' + id,
      'Expected canonical room URL after the asset redirect')
    await tab.waitForURL(origin + '/')
    await tab.getByText(/Сесія більше не діє/).first().waitFor()
    await tab.evaluate(path => {
      globalThis.history.pushState(null, '', path)
      globalThis.dispatchEvent(new globalThis.PopStateEvent('popstate'))
    }, encoded)
    await tab.locator('.notification').filter({ hasText: 'Сторінку не знайдено' }).waitFor()
    await tab.waitForURL(origin + '/')

    const preview = origin + '/api/profile-access/preview'
    for (const path of ['/recover', '/connect']) {
      let inert = false
      await tab.route(preview, async route => {
        inert = await tab.evaluate(() => {
          const controls = globalThis.document.querySelectorAll('.skip-link, header .brand')
          return controls.length === 2 && Array.from(controls).every(link => {
            link.focus()
            return link.closest('[inert]') && globalThis.document.activeElement !== link
          })
        })
        await route.continue()
      })
      await tab.goto('about:blank')
      await open(path + '#' + token)
      await tab.waitForURL(origin + '/')
      await tab.unroute(preview)
      check(inert, 'Private preview left navigation active')
      check(calls[0]?.pathname === '/api/profile-access/preview',
        'Private route skipped the preview')
      check(!calls.some(call => call.pathname === '/api/session' && call.activity), 'Private route renewed a session')
      check(calls.filter(call => call.method === 'POST').length === 1, 'Unexpected redemption or repeated preview')
      await checkPrivateState()
    }

    const homeHeading = tab.getByRole('heading', { name: 'Спільні витрати з друзями' })
    for (const hash of ['#walkthrough/start', '#expenses', '#preview']) {
      const url = origin + '/' + hash
      await tab.goto('about:blank')
      await tab.goto(url)
      await homeHeading.waitFor()
      check(calls.every(call => call.method === 'GET'), 'Unknown fragment has no writes')
      await tab.reload()
      await homeHeading.waitFor()
      check(calls.every(call => call.method === 'GET'), 'Reload has no writes')
      await tab.getByRole('link', { name: 'Створити кімнату' }).click()
      await tab.waitForURL(origin + '/create')
      await tab.goBack()
      await tab.waitForURL(url)
      await homeHeading.waitFor()
      await tab.goForward()
      await tab.waitForURL(origin + '/create')
      await tab.goBack()
      await tab.waitForURL(url)
      await homeHeading.waitFor()
      check(calls.every(call => call.method === 'GET'), 'History traversal has no writes')
    }
    // Start the failed-link check at the end of history, without a forward entry to replace.
    await tab.goForward()
    await tab.waitForURL(origin + '/create')
    await open('/#preview')
    await homeHeading.waitFor()
    const before = await tab.evaluate(() => globalThis.history.length)
    await open('/join?lang=en#' + token)
    await tab.waitForURL(origin + '/')
    check(calls.some(call => call.pathname === '/api/invitations/preview'), 'Localized link skipped preview')
    check(await tab.evaluate(() => globalThis.history.length) === before + 1, 'Failure pushed a second entry')
    await checkPrivateState()
    await tab.goBack()
    await tab.waitForURL(origin + '/#preview')
    await tab.goForward()
    await tab.waitForURL(origin + '/')

    for (const [state, name] of [[{ privacyNotice: true }, 'Конфіденційність'], [{ legalNotice: 'terms' }, 'Умови використання']]) {
      await tab.evaluate(value => globalThis.history.pushState(value, ''), state)
      await tab.reload()
      const notice = tab.getByRole('dialog', { name, exact: true })
      await notice.waitFor()
      await tab.goBack()
      await notice.waitFor({ state: 'detached' })
      await tab.goForward()
      await notice.waitFor()
      await tab.goBack()
      await notice.waitFor({ state: 'detached' })
    }
    // Both same-URL entries predate BrowserRouter. Neither has a router key.
    for (const state of [{ privacyNotice: true }, { legalNotice: 'privacy' }]) {
      const legacy = await context.newPage()
      await legacy.evaluate(url => globalThis.location.replace(url), origin)
      await legacy.waitForURL(origin + '/')
      await legacy.locator('.footer-utilities').waitFor()
      await legacy.evaluate(value => {
        globalThis.history.replaceState(null, '')
        globalThis.history.pushState(value, '')
      }, state)
      check(await legacy.evaluate(() => globalThis.history.length === 2), 'Expected two legacy entries')
      await legacy.reload()
      const privacy = legacy.getByRole('dialog', { name: 'Конфіденційність', exact: true })
      const opener = legacy.locator('.footer-utilities button[aria-label="Конфіденційність"]:focus')
      await privacy.waitFor()
      await legacy.goBack()
      await legacy.locator('dialog').waitFor({ state: 'detached', timeout: 3000 })
      await opener.waitFor({ timeout: 3000 })
      await legacy.goForward()
      await privacy.waitFor()
      await legacy.reload()
      await privacy.waitFor()
      await legacy.keyboard.press('Escape')
      await opener.waitFor({ timeout: 3000 })
      await legacy.locator('.footer-utilities button[aria-label="Умови використання"]').click()
      await legacy.getByRole('dialog', { name: 'Умови використання' }).waitFor({ timeout: 3000 })
      await legacy.keyboard.press('Escape')
      await legacy.locator('dialog').waitFor({ state: 'detached' })
      await legacy.reload()
      await legacy.locator('.footer-utilities').waitFor()
      check(await legacy.locator('dialog').count() === 0, 'A dismissed legacy notice returned on reload')
      await legacy.close()
    }

    // A restored tab can have a legacy dialog state with no preceding history entry.
    const restored = await context.newPage()
    await restored.evaluate(url => globalThis.location.replace(url), origin)
    await restored.waitForURL(origin + '/')
    await restored.evaluate(() => globalThis.history.replaceState({ privacyNotice: true }, ''))
    await restored.reload()
    const privacy = restored.getByRole('dialog', { name: 'Конфіденційність', exact: true })
    await privacy.waitFor()
    check(await restored.evaluate(() => globalThis.history.length === 1), 'Expected no Back destination')
    await restored.keyboard.press('Escape')
    await restored.locator('dialog').waitFor({ state: 'detached', timeout: 5000 })
    await restored.locator('.footer-utilities button[aria-label="Умови використання"]').click()
    const terms = restored.getByRole('dialog', { name: 'Умови використання', exact: true })
    await terms.waitFor({ timeout: 2500 })
    await restored.keyboard.press('Escape')
    await restored.locator('dialog').waitFor({ state: 'detached' })
    await restored.reload()
    await restored.locator('.footer-utilities').waitFor()
    check(await restored.locator('dialog').count() === 0, 'Reload restored a dismissed notice')
    await restored.close()

    const guide = tab.locator('.footer-utilities a[href="/#guide"]')
    const popup = context.waitForEvent('page')
    await guide.click({ modifiers: ['Control'] })
    const separate = await popup
    await separate.waitForURL(origin + '/#guide')
    check(tab.url() === origin + '/' && await tab.locator('dialog[open]').count() === 0, 'Modified click changed the opener')
  } finally {
    await context.close()
  }
}
