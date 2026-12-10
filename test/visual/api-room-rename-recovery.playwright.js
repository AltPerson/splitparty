// Run against the local Worker with disposable D1.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = []
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const role = (tab, kind, name) => tab.getByRole(kind, { name, exact: true })
  const api = async (tab, path, status, data) => {
    const response = await tab.request.fetch(base + path, { method: data === undefined ? 'GET' : 'POST', data, headers: { Origin: base } })
    check(response.status() === status, path + ' returned ' + response.status())
    return response.json()
  }
  const client = async (width) => {
    const context = await browser.newContext({ viewport: { width, height: 850 }, reducedMotion: 'reduce' })
    contexts.push(context)
    const tab = await context.newPage()
    check((await tab.request.post(base + '/api/session', { headers: { Origin: base } })).status() === 201, 'Seeded a guest session')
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
    for (const width of [320, 1440]) {
      const [host, member] = await Promise.all([client(width), client(width)])
      const initial = 'Кімната перед перейменуванням'
      const { room, joinCode, invitationUrl } = await api(host, '/api/rooms', 201, { name: initial, displayName: 'Мая' })
      const { participantId } = await api(member, '/api/invitations/join', 201, { code: joinCode, displayName: 'Іра' })
      const path = '/api/rooms/' + room.id
      await member.goto(base + '/rooms/' + room.id)
      const title = (name) => role(member, 'button', name)
      const input = role(member, 'textbox', 'Назва кімнати')
      const saved = member.getByRole('status').filter({ hasText: 'Назву збережено. Не вдалося оновити кімнату.' })
      const retry = role(member, 'button', 'Спробувати ще раз')
      const edit = async (previous, next) => { await title(previous).click(); await input.fill(next) }
      let writes = 0
      let failedReads = 0
      let blockReads = false
      let loseReceipt = false
      let captureNext = false
      let release
      let captured
      const hold = new Promise((resolve) => { release = resolve })
      const snapshot = new Promise((resolve) => { captured = resolve })
      await member.route(base + path + '/expenses?include=active*', async (route) => {
        if (captureNext) {
          captureNext = false
          const older = await route.fetch({ url: base + path + '/expenses?include=active' })
          check((await older.json()).details.room.name === initial, 'Held the real room snapshot from before the write')
          captured(route.request())
          await hold
          await route.fulfill({ response: older }).catch(() => undefined)
        } else if (blockReads) {
          failedReads++
          await route.fulfill({ status: 503, json: { error: { code: 'service_unavailable' } } })
        } else await route.continue()
      })
      await member.route(base + path + '/rename', async (route) => {
        writes++
        const result = await route.fetch()
        check(result.status() === 200, 'Worker accepted this room rename')
        blockReads = true
        if (loseReceipt) await route.abort()
        else await route.fulfill({ response: result })
      })
      try {
        await edit(initial, 'Перша збережена назва')
        captureNext = true
        await member.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('online')))
        await wake(member)
        const oldRequest = await snapshot
        await input.press('Enter')
        await saved.waitFor()
        await input.waitFor({ state: 'hidden' })
        release()
        check(failedReads > 0 && oldRequest.method() === 'GET', 'Post-receipt refresh replaces the old snapshot and retries a transient failure')
        await title(initial).and(member.locator(':focus')).waitFor()
        check((await api(host, path, 200)).room.name === 'Перша збережена назва', 'A second context observes the committed name')

        const beforeRetry = failedReads
        await retry.press('Enter')
        await retry.and(member.locator('button:enabled')).waitFor()
        await saved.waitFor()
        check(failedReads > beforeRetry && writes === 1, 'Repeated failure keeps confirmation and retries only the read')

        const { room: latest } = await api(host, path, 200)
        await api(host, path + '/rename', 200, { name: 'Назва іншого учасника', actorVersion: latest.membershipVersion, nameRevision: latest.nameRevision })
        blockReads = false
        await retry.press('Enter')
        await title('Назва іншого учасника').and(member.locator(':focus')).waitFor()
        await saved.waitFor({ state: 'detached' })
        check(writes === 1, 'Retry renders the latest server name without a second POST')

        loseReceipt = true
        await edit('Назва іншого учасника', 'Назва без підтвердження')
        await input.press('Enter')
        await input.and(member.locator('[aria-invalid="true"]')).waitFor()
        check(await saved.count() === 0 && await input.inputValue() === 'Назва без підтвердження',
          'An ambiguous write retains the draft and does not show confirmed-save copy')
        await input.press('Escape')
        blockReads = false
        await wake(member)
        await title('Назва без підтвердження').waitFor()

        loseReceipt = false
        await edit('Назва без підтвердження', 'Назва перед втратою доступу')
        await input.press('Enter')
        await saved.waitFor()
        const { room: beforeKick, participants } = await api(host, path, 200)
        await api(host, path + '/membership', 200, { action: 'kick', actorVersion: beforeKick.membershipVersion,
          rosterVersion: beforeKick.rosterVersion, subjectId: participantId,
          subjectVersion: participants.find(({ id }) => id === participantId).membershipVersion })
        blockReads = false
        await retry.press('Enter')
        await member.waitForURL(base + '/')
        check(await saved.count() === 0 && writes === 3, 'A real loss of membership wins over the confirmed-write notice and prevents replay')

        const kicked = await api(host, path, 200)
        await api(host, path + '/membership', 200, { action: 'grant', actorVersion: kicked.room.membershipVersion,
          rosterVersion: kicked.room.rosterVersion, subjectId: participantId,
          subjectVersion: kicked.participants.find(({ id }) => id === participantId).membershipVersion })
        await member.goto(invitationUrl)
        await role(member, 'button', 'Повернутися як Іра').click()
        await title('Назва перед втратою доступу').waitFor()
        check(await saved.count() === 0 && writes === 3, 'A restored membership does not inherit the earlier warning')
      } finally { release() }
    }
    return { viewports: [320, 1440], confirmedAndFailedRead: 'PASS', staleRead: 'PASS', retryAndFocus: 'PASS', competingName: 'PASS', ambiguousReceipt: 'PASS', lostMembership: 'PASS', restoredGeneration: 'PASS' }
  } finally { await Promise.all(contexts.map((context) => context.close())) }
}
