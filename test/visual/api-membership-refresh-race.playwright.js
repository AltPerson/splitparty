// Run against the local Worker with disposable D1.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = []
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true })
  const roomList = base + '/api/rooms'
  let pageErrors = 0
  const client = async () => {
    const context = await browser.newContext({ reducedMotion: 'reduce', locale: 'uk-UA' })
    contexts.push(context)
    const tab = await context.newPage()
    tab.on('pageerror', () => { pageErrors++ })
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
  const switchGuest = async (tab, replacement) => {
    await tab.context().clearCookies()
    await tab.context().addCookies(await replacement.context().cookies())
    await wake(tab)
  }

  async function checkCreationLimit(actor, submit, retry) {
    const [allowance, list] = await Promise.all([
      actor.waitForResponse(roomList + '/allowance'),
      actor.waitForResponse(roomList),
      wake(actor),
    ])
    check(allowance.ok() && (await allowance.json()).remaining === 0 && list.status() === 503,
      'The tab wakes with no creation allowance while the membership list is still unavailable')
    const dialog = role(actor, 'dialog', 'Створити кімнату')
    await dialog.getByRole('status').filter({ hasText: 'Твій ліміт створення кімнат вичерпано.' }).waitFor()
    check(await submit.isDisabled() && await retry.isVisible() && await retry.isEnabled(),
      'The daily limit blocks creation but keeps the read-only check available')
  }

  async function checkCodeGuestChange(replacement, joinCode, roomName) {
    const actor = await client()
    await actor.emulateMedia({ reducedMotion: 'no-preference' })
    let writes = 0
    actor.on('request', request => {
      if (request.url() === base + '/api/invitations/join' && request.method() === 'POST') writes++
    })
    const name = role(actor, 'textbox', 'Як тебе називати?')
    async function enterCode() {
      const code = role(actor, 'textbox', 'Є код кімнати?')
      await code.fill(joinCode)
      await code.press('Enter')
      await name.waitFor()
      check(actor.url() === base + '/join', 'The room code stays out of the current URL')
    }

    await actor.goto(base)
    await enterCode()
    // Leave the code flow without a reload. Back must not reopen the previous preview.
    await actor.evaluate(() => {
      globalThis.history.pushState(null, '', '/create')
      globalThis.dispatchEvent(new globalThis.PopStateEvent('popstate'))
    })
    await role(actor, 'dialog', 'Створити кімнату').waitFor()
    await actor.goBack()
    await actor.getByRole('alert').filter({ hasText: 'Відкрий запрошення або введи код кімнати' }).waitFor()
    await actor.waitForURL(base + '/')
    await enterCode()
    await name.fill('Старий гість')
    await switchGuest(actor, replacement)
    await actor.waitForURL(base + '/')
    await actor.getByText(/Сесія змінилася/).first().waitFor()
    check(!await actor.getByRole('dialog').count() && !await actor.getByText(roomName).count(),
      'The previous code preview disappears when the session changes')
    await enterCode()
    check(await name.inputValue() === '' && writes === 0, 'The new guest starts with an empty draft and no join writes')
  }

  async function checkDeletionGuestChange(host, replacement, roomId) {
    const context = await browser.newContext({ reducedMotion: 'reduce', storageState: await host.context().storageState() })
    contexts.push(context)
    const tab = await context.newPage()
    const endpoint = roomList + '/' + roomId + '/delete'
    const methods = []
    await tab.route(endpoint, route => {
      methods.push(route.request().method())
      return route.fulfill({ status: 503, json: { error: { code: 'room_operation_failed' } } })
    })
    await tab.goto(base)
    await role(tab, 'button', 'Видалити кімнату').click()
    const dialog = role(tab, 'dialog', 'Видалити кімнату?')
    await role(dialog, 'button', 'Видалити кімнату').click()
    await role(dialog, 'button', 'Перевірити стан').waitFor()
    await switchGuest(tab, replacement)
    await dialog.waitFor({ state: 'detached' })
    await role(tab, 'link', 'Створити кімнату').waitFor()
    check(methods.join() === 'POST' && !await role(tab, 'button', 'Перевірити стан').count(),
      'Changing guest drops deletion recovery without replaying or checking the old guest’s request')
  }

  async function checkLateMemberPreview(actor, replacement, invitationUrl) {
    const { guestId } = await (await replacement.request.get(base + '/api/session')).json()
    const preview = base + '/api/invitations/preview'
    const captured = Promise.withResolvers()
    const release = Promise.withResolvers()
    await actor.route(preview, async route => {
      const response = await route.fetch()
      captured.resolve(await response.json())
      await release.promise
      await route.fulfill({ response })
    }, { times: 1 })
    try {
      await actor.goto(invitationUrl)
      const member = await captured.promise
      check(member.activeMember === true, 'The original guest would redirect to their room')
      const [list] = await Promise.all([
        actor.waitForResponse(r => r.url() === roomList && r.request().headers()['x-expected-guest-id'] === guestId),
        switchGuest(actor, replacement),
      ])
      check(guestId && list.ok() && !(await list.json()).rooms.length, 'The replacement guest has no rooms')
      const delivered = actor.waitForResponse(preview)
      release.resolve()
      check((await delivered).ok(), 'The previous member’s preview reached the client')
      await actor.waitForURL(base + '/')
      await actor.getByText(/Сесія змінилася/).first().waitFor()
      check(await actor.getByText(member.room.name).count() === 0 && !await actor.getByRole('dialog').count(),
        'The previous guest’s room and invitation stay hidden')
    } finally { release.resolve() }
  }

  async function checkLateCreate() {
    const [actor, replacement] = await Promise.all([client(), client()])
    const { guestId } = await (await replacement.request.get(base + '/api/session')).json()
    check(guestId, 'The replacement session is active')
    const name = 'Кімната попереднього організатора'
    await actor.goto(base + '/create')
    const dialog = role(actor, 'dialog', 'Створити кімнату')
    await role(dialog, 'textbox', 'Назва кімнати').fill(name)
    await role(dialog, 'textbox', 'Як тебе називати?').fill('Іра')
    const submit = role(dialog, 'button', 'Створити кімнату')
    const committed = Promise.withResolvers()
    const release = Promise.withResolvers()
    let writes = 0
    await actor.route(roomList, async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      writes++
      const receipt = await route.fetch()
      committed.resolve(receipt.status())
      await release.promise
      await route.fulfill({ status: receipt.status(), json: await receipt.json() })
    })
    try {
      // Dispatch twice before React can render the busy state.
      await Promise.all([
        actor.waitForRequest(r => r.url() === roomList && r.method() === 'POST', { timeout: 10_000 }),
        dialog.locator('form').evaluate(form => {
          form.requestSubmit()
          form.requestSubmit()
        }),
      ])
      check(await committed.promise === 201, 'The first guest created a real room before switching')
      check(await submit.isDisabled() && await submit.getAttribute('aria-busy') === 'true',
        'The create form stays locked while the receipt is in flight')
      const [list] = await Promise.all([
        actor.waitForResponse(r => r.url() === roomList && r.request().method() === 'GET' &&
          r.request().headers()['x-expected-guest-id'] === guestId),
        switchGuest(actor, replacement),
      ])
      check(list.status() === 200 && (await list.json()).rooms.length === 0, 'The page loaded the replacement guest’s empty list')
      const changed = dialog.getByRole('status').filter({ hasText: 'Сесія змінилася' })
      await changed.waitFor()
      const delivered = actor.waitForResponse(r => r.url() === roomList && r.request().method() === 'POST')
      release.resolve()
      check((await delivered).status() === 201, 'The late receipt reached the original page')
      await submit.and(dialog.locator('button:not([aria-busy])')).waitFor()
      check(actor.url() === base + '/create' && await changed.isVisible() && await submit.isDisabled(),
        'The late success cannot navigate, replace the changed-session notice or enable another write')
      check(writes === 1, 'Two synchronous submits send only one create request')
      check(await dialog.getByRole('alert').filter({ hasText: /\S/ }).count() === 0, 'No stale error is announced')
      check(await actor.getByText(name).count() === 0, 'No room or recovery link from the original guest is shown')
    } finally { release.resolve() }
  }

  try {
    async function checkLostReceipt({ creating, failRead }) {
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
      let readsBeforeRetry = 0
      let blockReadBack = failRead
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
            currentStarted()
            await heldCurrent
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
        const submit = role(actor, 'button', creating ? 'Створити кімнату' : 'Приєднатися')
        await submit.click()
        if (!failRead) {
          await readingCurrent
          const finishedWake = actor.waitForResponse((response) => response.url() === roomList + '/former')
          await wake(actor)
          await finishedWake
          check(postWriteReads === 1, 'A subsequent wake shares the current membership fetch')
        } else {
          const retry = role(actor, 'button', 'Перевірити мої кімнати')
          await retry.waitFor()
          // retryGuestRead retries the 503 once before the manual check is offered.
          check(await submit.isDisabled() && writeCount === 1 && postWriteReads === 2,
            'A failed membership read blocks another write and offers a manual read retry')
          if (creating) await checkCreationLimit(actor, submit, retry)
          readsBeforeRetry = postWriteReads
          blockReadBack = false
          await retry.press('Enter')
          await readingCurrent
          check(await retry.isVisible() && await retry.isDisabled() && await retry.getAttribute('aria-busy') === 'true'
            && await submit.isDisabled(),
            'The manual check stays visible and busy and excludes another submission')
        }
        releaseCurrent()
        const found = role(actor, 'link', 'Відкрити кімнату · ' + name)
        await found.waitFor()
        check(postWriteReads === readsBeforeRetry + 1, 'Recovery needs only one fresh membership read')
        const listed = actor.locator('main').getByText(name, { exact: true })
        await listed.waitFor({ state: 'attached' })
        release()
        await lateOutcome
        check(oldRequest.failure() !== null, 'The earlier membership request is cancelled')
        check(await listed.count() === 1 && await found.count() === 1, 'Both the membership list and recovery link retain the room')
        const live = await actor.request.get(roomList)
        const rooms = (await live.json()).rooms
        check(writeCount === 1 && rooms.length === 1 && rooms[0].name === name, 'Recovery does not replay the write')
        if (creating && failRead) {
          await found.press('Enter')
          await actor.getByRole('heading', { level: 1, name, exact: true }).waitFor()
          check(actor.url() === base + '/rooms/' + rooms[0].id && writeCount === 1,
            'The recovery link opens the saved room without another creation')
        }
      } finally { release(); releaseCurrent() }
    }

    await checkLostReceipt({ creating: true, failRead: false })
    await checkLostReceipt({ creating: false, failRead: true })
    await checkLateCreate()
    const [host, original, replacement] = await Promise.all([client(), client(), client()])
    const created = await host.request.post(roomList, {
      headers: { Origin: base }, data: { name: 'Кімната попередньої сесії', displayName: 'Організатор' },
    })
    const { invitationUrl, joinCode, room } = await created.json()
    await checkDeletionGuestChange(host, replacement, room.id)
    await checkCodeGuestChange(replacement, joinCode, room.name)
    await checkLateMemberPreview(host, replacement, invitationUrl)
    await original.goto(invitationUrl)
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
      await switchGuest(original, replacement)
      await original.waitForURL(base + '/')
      release()
      await role(original, 'link', 'Створити кімнату').waitFor()
      check(oldRequest.failure() !== null && await original.getByRole('link', { name: /Кімната попередньої сесії/ }).count() === 0,
        'Old-session read-back is cancelled and cannot publish a link or room to the new session')
    } finally { release() }
    // The fifth creation uses the last daily slot. The preceding wake must still offer the create link.
    await checkLostReceipt({ creating: true, failRead: true })
    check(pageErrors === 0, 'No uncaught errors on the membership pages')
    return { createLostReceipt: 'PASS', joinLostReceipt: 'PASS', durableReadRetry: 'PASS', staleWakeCancellation: 'PASS',
      coalescedWake: 'PASS', identitySwitch: 'PASS', lateCreate: 'PASS', createReadRetry: 'PASS' }
  } finally { await Promise.all(contexts.map((context) => context.close())) }
}
