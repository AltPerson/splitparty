// Run against the local Worker with disposable D1.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = []
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true })
  const roomList = base + '/api/rooms'
  const client = async () => {
    const context = await browser.newContext({ reducedMotion: 'reduce' })
    contexts.push(context)
    const tab = await context.newPage()
    const created = await tab.request.post(base + '/api/session', { headers: { Origin: base } })
    check(created.status() === 201, 'Seeded an independent guest session')
    return tab
  }
  const wake = (tab) => tab.evaluate(() => {
    const doc = globalThis.document
    for (const state of ['hidden', 'visible']) {
      Object.defineProperty(doc, 'visibilityState', { configurable: true, value: state })
      doc.dispatchEvent(new globalThis.Event('visibilitychange', { bubbles: true }))
    }
    Reflect.deleteProperty(doc, 'visibilityState')
  })
  try {
    for (const creating of [true, false]) {
      const actor = await client()
      const name = creating ? 'Кімната після створення' : 'Кімната після вступу'
      if (creating) {
        await actor.goto(base)
        await role(actor, 'link', 'Створити кімнату').click()
        await role(actor, 'textbox', 'Назва кімнати').fill(name)
      } else {
        const host = await client()
        const response = await host.request.post(roomList, {
          headers: { Origin: base }, data: { name, displayName: 'Організатор' },
        })
        check(response.status() === 201, 'Host created a real room to join')
        await actor.goto((await response.json()).invitationUrl)
      }
      await role(actor, 'textbox', 'Як тебе називати?').fill('Данило')
      // Finish the initial landing read before capturing a separate wake snapshot.
      await actor.waitForLoadState('networkidle')
      let release
      let captured
      let releaseCurrent
      let currentStarted
      const held = new Promise((resolve) => { release = resolve })
      const snapshot = new Promise((resolve) => { captured = resolve })
      const heldCurrent = new Promise((resolve) => { releaseCurrent = resolve })
      const readingCurrent = new Promise((resolve) => { currentStarted = resolve })
      let holdNext = true
      let writeCount = 0
      let postWriteReads = 0
      let blockReadBack = !creating
      let committed = false
      const writeUrl = creating ? roomList : base + '/api/invitations/join'
      const dropWrite = async (route) => {
        writeCount++
        check((await route.fetch()).status() === 201, 'The Worker commits the write before the reply is lost')
        committed = true
        await route.abort()
      }
      await actor.route(roomList, async (route) => {
        if (route.request().method() === 'POST') return dropWrite(route)
        if (!holdNext) {
          if (committed) {
            postWriteReads++
            if (blockReadBack) return route.fulfill({ status: 503, json: { error: { code: 'service_unavailable' } } })
            if (creating && postWriteReads === 1) {
              currentStarted()
              await heldCurrent
            }
          }
          return route.continue()
        }
        holdNext = false
        const earlier = await route.fetch()
        check((await earlier.json()).rooms.length === 0, 'Wake GET captured the real pre-write empty list')
        captured(route.request())
        await held
        await route.fulfill({ response: earlier }).catch(() => undefined)
      })
      if (!creating) await actor.route(writeUrl, dropWrite)
      try {
        await wake(actor)
        const oldRequest = await snapshot
        const lateOutcome = Promise.race([
          actor.waitForEvent('requestfailed', (request) => request === oldRequest),
          actor.waitForEvent('requestfinished', (request) => request === oldRequest),
        ])
        await role(actor, 'button', creating ? 'Створити кімнату' : 'Приєднатися').click()
        if (creating) {
          await readingCurrent
          const finishedWake = actor.waitForResponse((response) => response.url() === roomList + '/former')
          await wake(actor)
          await finishedWake
          check(postWriteReads === 1, 'A subsequent wake shares the current membership fetch')
          releaseCurrent()
        } else {
          const retry = role(actor, 'button', 'Перевірити мої кімнати')
          await retry.waitFor()
          check(await role(actor, 'button', 'Приєднатися').isDisabled() && writeCount === 1,
            'A failed join read-back keeps the retry available and blocks another write')
          blockReadBack = false
          await retry.click()
        }
        const found = role(actor, 'link', 'Відкрити кімнату · ' + name)
        await found.waitFor()
        const listed = actor.locator('main').getByText(name, { exact: true })
        await listed.waitFor({ state: 'attached' })
        release()
        await lateOutcome
        check(oldRequest.failure() !== null, 'The earlier membership request is cancelled')
        check(await listed.count() === 1 && await found.count() === 1, 'Both the membership list and recovery link retain the room')
        const live = await actor.request.get(roomList)
        check(writeCount === 1 && (await live.json()).rooms.filter((room) => room.name === name).length === 1,
          'Recovery does not replay the write')
      } finally { release(); releaseCurrent() }
    }

    const [host, original, replacement] = await Promise.all([client(), client(), client()])
    const created = await host.request.post(roomList, {
      headers: { Origin: base }, data: { name: 'Кімната попередньої сесії', displayName: 'Організатор' },
    })
    await original.goto((await created.json()).invitationUrl)
    await role(original, 'textbox', 'Як тебе називати?').fill('Іра')
    let committed = false
    let captured
    let release
    const oldRead = new Promise((resolve) => { captured = resolve })
    const held = new Promise((resolve) => { release = resolve })
    await original.route(base + '/api/invitations/join', async (route) => {
      check((await route.fetch()).status() === 201, 'Original identity joined before its receipt was lost')
      committed = true
      await route.abort()
    })
    await original.route(roomList, async (route) => {
      if (!committed) return route.continue()
      committed = false
      const earlier = await route.fetch()
      check((await earlier.json()).rooms.length === 1, 'Old identity read-back found its membership')
      captured(route.request())
      await held
      await route.fulfill({ response: earlier }).catch(() => undefined)
    })
    try {
      await role(original, 'button', 'Приєднатися').click()
      const oldRequest = await oldRead
      await original.context().clearCookies()
      await original.context().addCookies(await replacement.context().cookies())
      await wake(original)
      await original.waitForURL(base + '/')
      release()
      await role(original, 'link', 'Створити кімнату').waitFor()
      check(oldRequest.failure() !== null && await original.getByRole('link', { name: /Кімната попередньої сесії/ }).count() === 0,
        'Old-session read-back is cancelled and cannot publish a link or room to the new session')
    } finally { release() }
    return { createLostReceipt: 'PASS', joinLostReceipt: 'PASS', durableReadRetry: 'PASS', staleWakeCancellation: 'PASS', coalescedWake: 'PASS', identitySwitch: 'PASS' }
  } finally { await Promise.all(contexts.map((context) => context.close())) }
}
