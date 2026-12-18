// Run against disposable local D1 with lost and delayed responses to real writes.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const ownerContext = await browser.newContext()
  const guestContext = await browser.newContext()
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const role = (tab, kind, name) => tab.getByRole(kind, { name, exact: true })
  const rooms = base + '/api/rooms'
  const guestName = 'Мая'

  async function loseWriteResponse(route) {
    const committed = await route.fetch()
    check(committed.status() === 201, 'The Worker committed the write before the response was lost')
    await route.abort()
  }

  async function openDraft(tab, { name, displayName }) {
    await role(tab, 'link', 'Створити кімнату').click()
    const dialog = role(tab, 'dialog', 'Створити кімнату')
    const title = role(dialog, 'textbox', 'Назва кімнати')
    const participant = role(dialog, 'textbox', 'Як тебе називати?')
    await title.fill(name)
    await participant.fill(displayName)
    return { dialog, title, participant, submit: role(dialog, 'button', 'Створити кімнату') }
  }

  async function submitAndGoBack(tab, { name, pendingPost }) {
    const { dialog, submit } = await openDraft(tab, { name, displayName: 'Мая' })
    const [post] = await Promise.all([
      tab.waitForRequest(request => request.url() === pendingPost && request.method() === 'POST'),
      submit.click(),
    ])
    await tab.goBack()
    await dialog.waitFor({ state: 'hidden' })
    return post
  }

  async function checkBackDuringSessionCreation(tab) {
    const session = base + '/api/session'
    const release = Promise.withResolvers()
    let writes = 0
    await tab.route(session, async route => {
      if (route.request().method() === 'POST') await release.promise
      await route.continue()
    })
    const countWrites = request => {
      if (request.url() === rooms && request.method() === 'POST') writes++
    }
    tab.on('request', countWrites)
    try {
      await submitAndGoBack(tab, { name: 'Залишена форма', pendingPost: session })
      const refreshed = tab.waitForResponse(rooms)
      release.resolve()
      check((await refreshed).ok(), 'The landing page loads the new guest’s rooms')
      await role(tab, 'link', 'Створити кімнату').waitFor()
      check(writes === 0 && tab.url() === base + '/', 'Leaving during session creation cancels the room submission')
    } finally {
      release.resolve()
      tab.off('request', countWrites)
      await tab.unroute(session)
    }
  }

  async function checkPreflight(tab) {
    const { dialog, title, submit } = await openDraft(tab, { name: 'Чернетка', displayName: 'Мая' })
    let failRead = true
    let reads = 0
    let writes = 0
    await tab.route(rooms, route => {
      if (route.request().method() === 'POST') {
        writes++
        return route.abort()
      }
      reads++
      if (failRead) return route.fulfill({ status: 503, json: { error: { code: 'service_unavailable' } } })
      return route.continue()
    })
    await submit.click()
    await dialog.getByText('Сервіс поки недоступний. Спробуй ще раз.', { exact: true }).waitFor()
    check(reads === 2 && writes === 0 && await submit.isEnabled() && await title.inputValue() === 'Чернетка',
      'A failed preflight retries the read once and leaves the draft ready to submit')
    check(await role(dialog, 'button', 'Перевірити мої кімнати').count() === 0, 'No uncertain write to reconcile')

    const name = 'Відкрито в іншій вкладці'
    const created = await tab.request.post(rooms, { headers: { Origin: base }, data: { name, displayName: 'Мая' } })
    check(created.status() === 201, 'The same guest creates a room outside the form')
    failRead = false
    await submit.click()
    await role(dialog, 'link', 'Відкрити кімнату · ' + name).waitFor()
    check(reads === 3 && writes === 0 && await submit.isDisabled(), 'A fresh preflight finds the room and prevents a second creation')
  }

  async function joinSameNamedRoom(tab, name) {
    const host = await browser.newContext()
    try {
      const headers = { Origin: base }
      const session = await host.request.post(base + '/api/session', { headers })
      check(session.status() === 201, 'A separate organizer starts a session')
      const created = await host.request.post(rooms, { headers, data: { name, displayName: 'Олена' } })
      check(created.status() === 201, 'The organizer creates another room with the same name')
      const { joinCode } = await created.json()
      // API setup shares the guest cookie without passing through the page’s Join counter.
      const joined = await tab.request.post(base + '/api/invitations/join', {
        headers, data: { code: joinCode, displayName: guestName },
      })
      check(joined.status() === 201, 'The returning guest joins the other room')
      return joined.json()
    } finally {
      await host.close()
    }
  }

  async function checkWrongRoomOnRestore(tab) {
    const roomPath = new globalThis.URL(tab.url()).pathname
    const detail = base + '/api' + roomPath
    const { room } = await (await tab.request.get(detail)).json()
    const left = await tab.request.post(detail + '/membership', {
      headers: { Origin: base },
      data: { action: 'leave', actorVersion: room.membershipVersion, rosterVersion: room.rosterVersion },
    })
    check(left.status() === 200, 'The joined participant leaves before returning')

    const other = await joinSameNamedRoom(tab, room.name)
    const returnUrl = base + '/#return-' + room.id
    const before = await checkCancelledReturn(tab, returnUrl)
    await tab.goto(returnUrl)
    const active = (await before.json()).rooms
    check(before.ok() && active.length === 1 && active[0].id === other.roomId && other.roomId !== room.id,
      'Only the other room is active before restore')
    const guestId = before.request().headers()['x-expected-guest-id']
    const restore = role(tab, 'button', 'Повернутися як ' + guestName)
    let restores = 0
    await tab.route(base + '/api/invitations/restore', async route => {
      restores++
      check(guestId && route.request().headers()['x-expected-guest-id'] === guestId,
        'Restore belongs to the guest who opened the return screen')
      const response = await route.fetch()
      const receipt = await response.json()
      check(response.status() === 200 && receipt.roomId === room.id && receipt.participantId === room.participantId,
        'The Worker restores the original participant')
      // Order the real memberships for this recovery read only, regardless of creation time.
      await tab.route(rooms, async read => {
        const response = await read.fetch()
        const list = await response.json()
        if (list.rooms[0]?.id === room.id) list.rooms.reverse()
        await read.fulfill({ response, json: list })
      }, { times: 1 })
      // Keep a valid receipt shape so only the comparison with the preview can reject it.
      await route.fulfill({ response, json: { ...receipt, roomId: globalThis.crypto.randomUUID() } })
    })

    const [read] = await Promise.all([
      tab.waitForRequest(request => restores > 0 && request.url() === rooms && request.method() === 'GET'),
      restore.click(),
    ])
    const after = await read.response()
    check(after?.ok() && read.headers()['x-expected-guest-id'] === guestId,
      'Recovery reads the same guest’s memberships')
    const memberships = (await after.json()).rooms
    const [first, restored] = memberships
    check(memberships.length === 2 && first.id === other.roomId && restored.id === room.id,
      'Recovery receives the other room first and the restored room second')
    check(first.name === room.name && restored.name === room.name, 'The room names are indistinguishable')
    check(first.participantId === other.participantId && restored.participantId === room.participantId,
      'Both memberships belong to the expected participants')
    check(tab.url() === returnUrl, 'A mismatched receipt cannot redirect the guest')

    const open = role(tab, 'link', 'Відкрити кімнату · ' + room.name)
    await open.waitFor()
    await restore.and(tab.locator('button:not([aria-busy])')).waitFor()
    check(await restore.isDisabled(), 'Restore stays disabled after recovery finishes')
    check(await open.getAttribute('href') === roomPath, 'The recovery link targets the original room')
    await open.click()
    await tab.getByRole('heading', { level: 1, name: room.name, exact: true }).waitFor()
    check(tab.url() === base + roomPath && restores === 1, 'Opening the original room never replays restore')
  }

  async function checkCancelledReturn(tab, returnUrl) {
    const preview = base + '/api/invitations/preview'
    const release = Promise.withResolvers()
    let writes = 0
    const countRestore = request => {
      if (request.url() === base + '/api/invitations/restore') writes++
    }
    tab.on('request', countRestore)
    await tab.route(preview, async route => {
      const response = await route.fetch()
      check(response.ok(), 'The former room is available before cancellation')
      await release.promise
      await route.fulfill({ response })
    }, { times: 1 })
    try {
      const [pending, memberships] = await Promise.all([tab.waitForRequest(preview), tab.waitForResponse(rooms), tab.goto(returnUrl)])
      const loading = role(tab, 'dialog', 'Повернення до кімнати')
      await role(loading, 'button', 'Скасувати').click()
      await tab.waitForURL(base + '/')
      await loading.waitFor({ state: 'hidden' })
      // Chromium reports the terminal request event once the intercepted response is released.
      const settled = Promise.race([
        tab.waitForEvent('requestfailed', request => request === pending),
        tab.waitForEvent('requestfinished', request => request === pending),
      ])
      release.resolve()
      await settled
      check(pending.failure() !== null, 'Cancellation aborts the pending return preview')
      check(tab.url() === base + '/' && writes === 0 && await tab.locator('dialog[open], .notification').count() === 0,
        'A cancelled preview cannot reopen the sheet, report an error or restore membership')
      return memberships
    } finally {
      release.resolve()
      tab.off('request', countRestore)
    }
  }

  async function checkLateSuccessAfterBack(tab) {
    const name = 'Кімната після повернення'
    await tab.goto(base)
    const release = Promise.withResolvers()
    let writes = 0
    await tab.route(rooms, async route => {
      if (route.request().method() !== 'POST') return route.continue()
      writes++
      const response = await route.fetch()
      await release.promise
      await route.fulfill({ response })
    })
    try {
      const post = await submitAndGoBack(tab, { name, pendingPost: rooms })
      const refreshed = ['', '/allowance', '/availability'].map(path =>
        tab.waitForRequest(request => request.url() === rooms + path && request.method() === 'GET'))
      release.resolve()

      const reads = await Promise.all(refreshed)
      const responses = await Promise.all(reads.map(request => request.response()))
      check((await post.response())?.status() === 201 && responses.every(response => response?.ok()),
        'A late creation refreshes rooms, personal allowance and shared availability')
      const guestId = post.headers()['x-expected-guest-id']
      const [membership, allowance] = reads
      check(guestId && [membership, allowance].every(request => request.headers()['x-expected-guest-id'] === guestId),
        'Both private reads belong to the guest who submitted')
      await role(tab, 'link', 'Увійти до кімнати: ' + name).waitFor()
      check(tab.url() === base + '/' && writes === 1, 'A late success neither redirects nor repeats the write')
    } finally { release.resolve() }
  }

  try {
    const owner = await ownerContext.newPage()
    const guest = await guestContext.newPage()
    let guestErrors = 0
    guest.on('pageerror', () => { guestErrors++ })
    await checkBackDuringSessionCreation(page)
    await checkPreflight(page)

    let creates = 0
    let readsAfterLoss = 0
    await owner.route(rooms, route => {
      if (route.request().method() === 'GET') {
        if (creates === 1) readsAfterLoss++
        return route.continue()
      }
      creates++
      return creates === 1 ? route.abort() : loseWriteResponse(route)
    })
    await owner.goto(base)
    const { title, participant, submit } = await openDraft(owner, { name: 'Кімната після збою', displayName: 'Данило' })
    await submit.click()
    await owner.getByText('Кімнати немає у твоєму списку. Можеш спробувати ще раз.', { exact: true }).waitFor()
    check(creates === 1 && readsAfterLoss === 1 && await submit.isEnabled(),
      'One empty read-back allows only explicit retry')
    check(await title.inputValue() === 'Кімната після збою' && await participant.inputValue() === 'Данило',
      'Losing the request before commit preserves both fields')

    await submit.click()
    const resume = 'Відкрити кімнату · Кімната після збою'
    await role(owner, 'link', resume).waitFor()
    check(creates === 2, 'Only the explicit retry issued another POST')
    check(await submit.isDisabled(), 'Resolved ambiguous creation cannot be replayed')
    check(await title.inputValue() === 'Кімната після збою', 'The creation draft is preserved')
    await role(owner, 'link', resume).click()
    await role(owner, 'heading', 'Кімната після збою').waitFor()
    await role(owner, 'button', 'Запросити друзів').click()
    const code = await owner.locator('.invite-code code').innerText()
    let joins = 0
    await guest.route(base + '/api/invitations/join', route => {
      if (route.request().method() !== 'POST') return route.continue()
      joins++
      return loseWriteResponse(route)
    })
    await guest.goto(base)
    await role(guest, 'textbox', 'Є код кімнати?').fill(code)
    await role(guest, 'button', 'Приєднатися до кімнати').click()
    const createProfile = role(guest, 'radio', 'Створити свій профіль')
    if (await createProfile.count()) await createProfile.check()
    await role(guest, 'textbox', 'Як тебе називати?').fill(guestName)
    await role(guest, 'button', 'Приєднатися').click()
    await role(guest, 'link', resume).waitFor()
    check(joins === 1, 'The lost join response produced one membership and no client replay')
    await role(guest, 'link', resume).click()
    await role(guest, 'heading', 'Кімната після збою').waitFor()
    check(new globalThis.URL(guest.url()).pathname === new globalThis.URL(owner.url()).pathname, 'Membership reconciliation opens the same real room')
    await checkWrongRoomOnRestore(guest)
    check(joins === 1, 'Restore recovery never falls back to a new join')
    await checkLateSuccessAfterBack(guest)
    check(guestErrors === 0, 'The guest page raised no uncaught errors')
    return { preflight: true, createRequestLost: true, createResponseLost: true, joinResponseLost: true,
      cancelledReturn: true, wrongRoomOnRestore: true, lateSuccess: true, mutationReplays: 0 }
  } finally {
    await Promise.all([ownerContext.close(), guestContext.close()])
  }
}
