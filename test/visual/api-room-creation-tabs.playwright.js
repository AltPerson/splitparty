// Two tabs share the guest cookie but keep independent drafts and membership caches.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const rooms = base + '/api/rooms'
  const browser = page.context().browser()
  let pageErrors = 0
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const wake = tab => tab.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('focus')))

  async function startGuest(context) {
    const session = await context.request.post(base + '/api/session', { headers: { Origin: base } })
    check(session.status() === 201, 'A new guest session starts')
    return (await session.json()).guestId
  }

  async function draft(tab, title) {
    tab.on('pageerror', () => { pageErrors++ })
    await tab.goto(base + '/create')
    const dialog = tab.getByRole('dialog')
    const name = dialog.getByRole('textbox', { name: /Назва кімнати|Room name/ })
    const participant = dialog.getByRole('textbox', { name: /Як тебе називати|What should we call you/ })
    await name.fill(title)
    await participant.fill('Іра')
    const submit = dialog.getByRole('button', { name: /Створити кімнату|Create a room/ })
    return { dialog, name, participant, submit }
  }

  async function checkOtherTab(discovery) {
    const context = await browser.newContext({
      locale: discovery === 'refresh' ? 'en-GB' : 'uk-UA',
      viewport: { width: 375, height: 812 },
    })
    try {
      await startGuest(context)
      const first = await context.newPage()
      const second = await context.newPage()
      const { dialog, name, participant, submit } = await draft(first, 'Чернетка')
      const other = await draft(second, 'Інша вкладка')
      let writes = 0
      await first.route(rooms, route => {
        if (route.request().method() !== 'POST') return route.continue()
        writes++
        return route.abort()
      })

      const empty = dialog.getByRole('status').filter({ hasText: /Кімнати немає|isn’t in your list/ })
      if (discovery !== 'preflight') {
        await submit.click()
        await empty.waitFor()
        check(writes === 1 && await submit.isEnabled(), 'The lost request permits explicit retry')
      }
      await other.submit.click()
      await second.waitForURL('**/rooms/*')
      check(await submit.isEnabled(), 'The first tab has not refreshed yet')
      if (discovery === 'refresh') {
        await wake(first)
      } else {
        await submit.press('Enter')
      }

      const link = dialog.getByRole('link', { name: /Інша вкладка/ })
      await link.waitFor()
      await submit.and(first.locator('button:not([aria-busy])')).waitFor()
      const explanation = /У тебе вже є відкрита кімната|You already have an open room/
      check(await empty.count() === 0 && await dialog.getByRole('alert').filter({ hasText: /\S/ }).count() === 0,
        discovery + ' retires stale empty-list and connection messages')
      check(await dialog.getByRole('status').filter({ hasText: explanation }).count() === 1 &&
        await dialog.getByText(explanation).count() === 1, discovery + ' announces the open room once')
      check(await submit.isDisabled() && await name.inputValue() === 'Чернетка' && await participant.inputValue() === 'Іра',
        'The original draft stays visible with creation blocked')
      check(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth), 'The explanation fits a narrow dialog')
      await link.press('Enter')
      await first.waitForURL(second.url())
      await first.getByRole('heading', { level: 1, name: 'Інша вкладка' }).waitFor()
      check(writes === (discovery === 'preflight' ? 0 : 1), 'Opening the confirmed room sends no extra creation')
    } finally {
      await context.close()
    }
  }

  async function checkGuestSwitchDuringManualRead() {
    const context = await browser.newContext({ locale: 'uk-UA' })
    const release = Promise.withResolvers()
    try {
      const original = await startGuest(context)
      const tab = await context.newPage()
      const { dialog, submit } = await draft(tab, 'Кімната попереднього гостя')
      const held = Promise.withResolvers()
      let phase = 'preflight'
      await tab.route(rooms, async route => {
        const request = route.request()
        if (request.method() === 'POST') {
          check((await route.fetch()).status() === 201, 'The original guest saved a room')
          phase = 'automatic'
          return route.abort()
        }
        if (phase === 'preflight' || request.headers()['x-expected-guest-id'] !== original) return route.continue()
        if (phase === 'automatic') return route.fulfill({ status: 503, json: { error: { code: 'service_unavailable' } } })
        const response = await route.fetch()
        check((await response.json()).rooms.length === 1, 'The held read contains the saved room')
        held.resolve(request)
        await release.promise
        await route.fulfill({ response })
      })

      await submit.click()
      const retry = dialog.getByRole('button', { name: 'Перевірити мої кімнати' })
      await retry.waitFor()
      phase = 'manual'
      await retry.click()
      const pending = await held.promise
      await context.clearCookies()
      const replacement = await startGuest(context)
      const [list] = await Promise.all([
        tab.waitForResponse(r => r.url() === rooms && r.request().headers()['x-expected-guest-id'] === replacement),
        wake(tab),
      ])
      check((await list.json()).rooms.length === 0, 'The replacement guest has no rooms')
      await dialog.getByRole('status').filter({ hasText: 'Сесія змінилася' }).waitFor()
      release.resolve()
      check(await dialog.getByRole('alert').filter({ hasText: /\S/ }).count() === 0,
        'The session change retires the previous guest’s connection alert')
      check(pending.failure() !== null && await retry.count() === 0 && await dialog.getByRole('link').count() === 0 &&
        await submit.isDisabled(), 'The old read is cancelled and the new guest has no stale recovery actions')
    } finally {
      release.resolve()
      await context.close()
    }
  }

  await checkOtherTab('retry')
  await checkOtherTab('refresh')
  await checkOtherTab('preflight')
  await checkGuestSwitchDuringManualRead()
  check(pageErrors === 0, 'No uncaught errors during room recovery')
}
