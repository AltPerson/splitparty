// Run against a disposable local Worker and D1. Response loss happens after the real Worker writes.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = []
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const role = (tab, kind, name) => tab.getByRole(kind, { name, exact: true })
  const api = async (tab, path, method = 'GET', data) => tab.request.fetch(base + path, { method, headers: await financeHeaders(tab, base, path, method), data })
  const newTab = async () => {
    const context = await browser.newContext({ viewport: { width: 320, height: 680 }, reducedMotion: 'reduce' })
    context.setDefaultTimeout(12_000)
    contexts.push(context)
    return context.newPage()
  }
  const createSession = async (tab) => {
    const result = await api(tab, '/api/session', 'POST')
    check(result.status() === 201, 'Seeded the independent test session')
    return (await result.json()).guestId
  }
  const openRoomDialog = async (tab, label) => {
    const opener = label === 'Люди' ? tab.getByRole('button', { name: /^Люди,/ }) : role(tab, 'button', label)
    await opener.press('Enter')
    const dialog = role(tab, 'dialog', label === 'Видалити кімнату' ? 'Видалити кімнату?' : label)
    await dialog.waitFor()
    return dialog
  }
  const drop = async (tab, path, responses) => {
    await tab.route(base + path, async (route) => {
      const result = await route.fetch()
      responses.push(result.status())
      await route.abort()
    })
  }
  const hold = async (tab, path, { loseResponse = false, method } = {}) => {
    const received = Promise.withResolvers()
    const release = Promise.withResolvers()
    const statuses = []
    await tab.route(base + path, async (route) => {
      if (method && route.request().method() !== method) return route.continue()
      const result = await route.fetch()
      statuses.push(result.status())
      received.resolve(result.status())
      await release.promise
      if (loseResponse) await route.abort()
      else await route.fulfill({ response: result })
    })
    return { received: received.promise, release: release.resolve, statuses }
  }
  const checkLockedSheet = async (tab, dialog) => {
    const close = role(dialog, 'button', 'Закрити вікно')
    await dialog.locator('button[aria-busy="true"]:disabled').waitFor()
    await tab.keyboard.press('Escape')
    check(await dialog.isVisible(), 'Escape cannot dismiss an in-flight write')
    check(await close.isDisabled(), 'Close button is disabled during a pending write')
    const box = await close.boundingBox()
    await tab.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    check(await dialog.isVisible(), 'Clicking Close cannot dismiss an in-flight recovery write')
    await tab.mouse.click(tab.viewportSize().width / 2, 2)
    check(await dialog.isVisible(), 'The backdrop cannot dismiss an in-flight recovery write')
  }
  async function checkRenameRecovery(tab, people, path) {
    const endpoint = path + '/rename-profile'
    const rename = 'Перейменувати вільний профіль'
    const open = role(people, 'button', rename)
    const dialog = role(tab, 'dialog', rename)
    const field = role(dialog, 'textbox', 'Ім’я або нікнейм')
    await open.click()
    const lost = await hold(tab, endpoint, { loseResponse: true })
    try {
      await field.fill('Марія')
      await field.press('Enter')
      check(await lost.received === 200, 'Worker committed the rename before losing its receipt')
      await checkLockedSheet(tab, dialog)
      await dialog.locator('form').evaluate(form => form.requestSubmit())
    } finally { lost.release() }
    await dialog.getByText('Нове ім’я вже відображається у списку.', { exact: true }).waitFor()
    check(lost.statuses.length === 1, 'Recovery observes the new name without replaying the rename')
    await tab.unroute(base + endpoint)
    await tab.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })

    await open.click()
    await field.fill('Марічка')
    const overview = base + path + '/expenses?include=active**'
    let writes = 0
    const failRead = route => route.abort()
    await tab.route(base + endpoint, async route => {
      writes++
      const response = await route.fetch()
      check(response.status() === 200, 'Second rename is confirmed')
      await tab.route(overview, failRead)
      await route.fulfill({ response })
    })
    await field.press('Enter')
    await dialog.getByText(/Зміну збережено/).waitFor()
    check(await role(dialog, 'button', 'Зберегти').isDisabled(), 'An unverified roster blocks another write')
    await tab.unroute(overview, failRead)
    const retry = role(dialog, 'button', 'Перевірити стан кімнати')
    const [read] = await Promise.all([tab.waitForResponse(overview), retry.click()])
    await dialog.waitFor({ state: 'hidden' })
    await people.getByText('Марічка', { exact: true }).waitFor()
    check(read.ok() && read.request().method() === 'GET' && writes === 1, 'Checking the roster retries only the read')
    await tab.unroute(base + endpoint)
  }
  const checkLockedNavigation = async (tab, url) => {
    await tab.getByRole('status').filter({ hasText: 'Відновлюємо' }).waitFor()
    const modal = role(tab, 'dialog', 'Відновити доступ')
    const cancel = role(modal, 'button', 'Скасувати')
    check(await cancel.isDisabled(), 'Cancellation is disabled during redemption')
    await tab.keyboard.press('Escape')
    const afterEscape = await tab.evaluate(() => ({
      path: globalThis.location.pathname,
      dialogOpen: globalThis.document.querySelector('.recovery-prompt')?.hasAttribute('open') ?? false,
    }))
    check(tab.url() === url && await modal.isVisible(), 'Escape cannot dismiss the active modal during redemption ' + JSON.stringify(afterEscape))
    await cancel.evaluate((button) => button.click())
    check(tab.url() === url && await modal.isVisible(), 'The disabled cancel control cannot navigate during redemption')
    await tab.mouse.click(tab.viewportSize().width / 2, 2)
    check(tab.url() === url && await modal.isVisible(), 'The backdrop cannot dismiss an in-flight redemption')
    check(await tab.locator('header .brand').evaluate((link) => {
      link.focus()
      return link.closest('[inert]') !== null && link.ownerDocument.activeElement !== link
    }), 'The underlying home is inert while recovery is open')
  }
  const issue = async (tab) => {
    const result = await api(tab, '/api/recovery', 'POST')
    check(result.status() === 201, 'Worker issued a private recovery credential')
    return (await result.json()).recoveryUrl
  }
  const recoverApi = (tab, url) =>
    api(tab, '/api/recovery/redeem', 'POST', { token: new globalThis.URL(url).hash.slice(1) })
  try {
    const owner = await newTab()
    const other = await newTab()
    const racingIssuer = await newTab()
    const raceA = await newTab()
    const raceB = await newTab()
    const firstGuest = await createSession(owner)
    const otherGuest = await createSession(other)
    check((await api(other, '/api/recovery', 'DELETE')).status() === 204, 'Identity without memberships can still revoke a credential through the API')
    const creation = await api(owner, '/api/rooms', 'POST', { name: 'Кімната зі збоями', displayName: 'Іра' })
    check(creation.status() === 201, 'Seeded room through the real API')
    const { room } = await creation.json()
    const path = '/api/rooms/' + room.id
    await owner.goto(base + '/rooms/' + room.id)
    await role(owner, 'heading', room.name).waitFor()
    check((await api(other, path + '/participants', 'POST', { displayName: 'Сторонній' })).status() === 404, 'Outsider cannot add people')
    const people = await openRoomDialog(owner, 'Люди')
    await role(people, 'button', 'Додати людину').click()
    const additions = []
    await drop(owner, path + '/participants', additions)
    await role(people, 'textbox', 'Ім’я або нікнейм').fill('Мая')
    await role(people, 'button', 'Додати').press('Enter')
    await people.getByRole('status').filter({ hasText: 'Хто його додав, підтвердити не вдалося' }).waitFor()
    check(additions.length === 1 && additions[0] === 201, 'Lost response does not replay participant write')
    check((await (await api(owner, path)).json()).participants.filter(({ displayName }) => displayName === 'Мая').length === 1, 'Roster contains one added profile')
    await checkRenameRecovery(owner, people, path)
    await owner.keyboard.press('Escape')
    await people.waitFor({ state: 'hidden' })

    const organizerInvite = await (await api(owner, path + '/invitation')).json()
    check(Boolean(organizerInvite?.joinCode), 'Organizer can retrieve the real join code')
    await owner.context().setOffline(true)
    await owner.waitForFunction(() => !globalThis.navigator.onLine)
    check((await api(other, '/api/invitations/join', 'POST', { code: organizerInvite.joinCode, displayName: 'Оля' })).status() === 201, 'Independent guest joins while the organizer is offline')
    const refresh = owner.waitForResponse((response) => response.url().startsWith(base + path + '/expenses?include=active') && response.request().method() === 'GET')
    await owner.context().setOffline(false)
    check((await refresh).status() === 200, 'The room refreshes when the browser reconnects')
    await role(owner, 'button', /^Люди, 3 людини\./).waitFor()
    check((await api(other, path + '/participants', 'POST', { displayName: 'Тарас' })).status() === 201, 'A regular member can add a profile')
    let sessionReads = 0
    owner.on('request', (request) => {
      if (request.method() === 'GET' && request.url() === base + '/api/session') sessionReads++
    })
    // Model the hidden-to-visible transition independently of headless tab ordering.
    await owner.evaluate(() => {
      const doc = globalThis.document
      for (const state of ['hidden', 'visible']) {
        Object.defineProperty(doc, 'visibilityState', { configurable: true, value: state })
        doc.dispatchEvent(new globalThis.Event('visibilitychange', { bubbles: true }))
      }
    })
    await role(owner, 'button', /^Люди, 4 людини\./).waitFor()
    check(sessionReads === 0, 'Room refresh on focus avoids a redundant session read')
    await owner.evaluate(() => Reflect.deleteProperty(globalThis.document, 'visibilityState'))

    const response = await api(owner, path + '/expenses', 'POST', {
      description: 'Незавершена витрата', amount: 100, payerId: room.participantId, consumerIds: [room.participantId],
    })
    check(response.status() === 201, 'Seeded one pending expense via the real API')
    const deletion = await openRoomDialog(owner, 'Видалити кімнату')
    await role(deletion, 'button', 'Скасувати').click()
    check((await api(owner, path)).status() === 200, 'Cancellation keeps the room and the pending expense available')

    // Lose the deletion receipt on a separate room so recovery still has a live membership.
    const removedFixture = await api(other, '/api/rooms', 'POST', { name: 'Окреме видалення', displayName: 'Оля' })
    check(removedFixture.status() === 201, 'The independent session created its own room')
    const removedRoom = (await removedFixture.json()).room
    const removedPath = '/api/rooms/' + removedRoom.id
    const pending = await api(other, removedPath + '/expenses', 'POST', {
      description: 'До видалення', amount: 100, payerId: removedRoom.participantId, consumerIds: [removedRoom.participantId],
    })
    check(pending.status() === 201, 'Physical removal fixture has an actual pending expense')
    await other.goto(base + '/rooms/' + removedRoom.id)
    const remove = await openRoomDialog(other, 'Видалити кімнату')
    const lost = await hold(other, removedPath + '/delete', { loseResponse: true, method: 'POST' })
    try {
      await role(remove, 'button', 'Видалити кімнату').click()
      check(await lost.received === 200, 'The deletion actually committed on D1')
    } finally { lost.release() }
    await role(remove, 'button', 'Перевірити стан').click()
    await remove.getByText('Дані кімнати повністю видалено.').waitFor()
    check(lost.statuses.length === 1 && (await api(other, removedPath)).status() === 404,
      'A status check confirms the removal without another delete POST')
    await role(remove, 'button', 'Готово').click()
    const old = await issue(owner)
    const modes = await openRoomDialog(owner, 'Доступ до профілю')
    const recovery = role(owner, 'dialog', 'Перенесення доступу')
    const delayedIssue = await hold(owner, '/api/profile-access', { loseResponse: true, method: 'POST' })
    try {
      await role(modes, 'button', /^Перенести доступ/).press('Enter')
      check(await delayedIssue.received === 201, 'The real Worker issued a replacement')
      await checkLockedSheet(owner, recovery)
    } finally {
      delayedIssue.release()
    }
    await recovery.getByRole('alert').filter({ hasText: 'Не вдалося підтвердити створення посилання' }).waitFor()
    check(delayedIssue.statuses.length === 1 && await recovery.locator('code').count() === 0, 'Ambiguous issuance does not replay or reveal a stale link')
    check((await recoverApi(other, old)).status() === 400, 'The old link became invalid despite the lost response')
    await owner.unroute(base + '/api/profile-access')
    const replacement = await hold(owner, '/api/profile-access', { method: 'POST' })
    try {
      await role(recovery, 'button', 'Оновити посилання').click({ timeout: 65_000 })
      check(await replacement.received === 201, 'The real Worker issued a fresh link')
      await checkLockedSheet(owner, recovery)
    } finally {
      replacement.release()
    }
    const fresh = await recovery.locator('code').textContent()
    await role(recovery, 'button', 'Закрити вікно').click()
    await recovery.waitFor({ state: 'hidden' })

    const unrelatedCookies = (await other.context().storageState()).cookies
    const redemption = await hold(other, '/api/profile-access/redeem', { loseResponse: true })
    const preview = other.waitForResponse(base + '/api/profile-access/preview')
    try { await other.goto(fresh) } catch { throw new Error('Recovery URL did not open') }
    check((await preview).ok(), 'The fresh link previews successfully before reconciliation is intercepted')
    const confirm = role(other, 'button', 'Підтвердити перенесення')
    await confirm.waitFor()
    const sessionCheck = await hold(other, '/api/session')
    try {
      try {
        await confirm.press('Enter')
        check(await redemption.received === 200, 'The real Worker redeemed the recovery link')
        await checkLockedNavigation(other, fresh)
        await other.context().addCookies(unrelatedCookies)
      } finally {
        redemption.release()
      }
      check(await sessionCheck.received === 200, 'The Worker found the unrelated session during reconciliation')
      await checkLockedNavigation(other, fresh)
    } finally {
      sessionCheck.release()
    }
    await other.getByRole('alert').filter({ hasText: 'Не вдалося підтвердити результат' }).waitFor()
    check(redemption.statuses.length === 1, 'The committed redemption response was dropped without replay')
    check(other.url() === base + '/', 'Uncertain redemption shows its outcome on the landing page and removes the fragment')
    check((await (await api(other, '/api/session')).json()).guestId === otherGuest, 'The unrelated device retained its original cookie')
    check((await api(owner, '/api/session')).status() === 401, 'The committed redemption revoked the earlier session')
    check((await recoverApi(raceA, fresh)).status() === 400, 'Lost response does not make the single-use token reusable')
    check(await role(other, 'button', 'Спробувати ще раз').count() === 0, 'Uncertain redemption is not offered for replay')
    await other.bringToFront()
    await other.mouse.move(4, (other.viewportSize()?.height ?? 600) - 4)
    await other.locator('main h1').focus()
    await other.locator('.notification').waitFor({ state: 'detached', timeout: 5000 })
    const lookup = role(other, 'button', 'Перевірити мої кімнати')
    check(await lookup.isEnabled() && await other.locator('main').getByText(/Не вдалося підтвердити результат/).isVisible(),
      'An uncertain redemption retains its explanation and a read-only check after the toast expires')
    await lookup.click()
    await lookup.waitFor({ state: 'detached' })
    check(redemption.statuses.length === 1 && other.url() === base + '/', 'Checking rooms does not replay redemption')

    const raceGuest = await createSession(racingIssuer)
    const raceLink = await issue(racingIssuer)
    const outcomes = await Promise.all([recoverApi(raceA, raceLink), recoverApi(raceB, raceLink)])
    check(outcomes.map((result) => result.status()).sort().join(',') === '200,400', 'Concurrent redemption produces exactly one winner')
    const winner = outcomes[0].status() === 200 ? raceA : raceB
    check((await (await api(winner, '/api/session')).json()).guestId === raceGuest && raceGuest !== firstGuest, 'The winner restores the intended identity')
    return { cancelledDeletion: true, ambiguousDeletion: true, ambiguousParticipant: true, ambiguousRecovery: true, concurrentRedemption: true, recoveryBusyControls: true }
  } finally {
    await Promise.all(contexts.map((context) => context.close()))
  }
}
