// Simulate edge refusals locally while successful requests use the real Worker.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = []
  const tab = async () => {
    const context = await browser.newContext({ reducedMotion: 'reduce' })
    contexts.push(context)
    return context.newPage()
  }
  const check = (value, reason) => { if (!value) throw Error(reason) }
  const button = (scope, name) => scope.getByRole('button', { name, exact: true })
  const routeFeedback = (client) => client.getByRole('region', { name: 'Стан відкриття сторінки' })
  const request = async (client, path, data, expected = 201) => {
    const r = await client.request.post(base + path, { data, headers: { Origin: base } })
    check(r.status() === expected, path + ' returned ' + r.status())
    return r.json()
  }
  const limitOnce = async (client, path, method, { json = false, retryAfter = '2' } = {}) => {
    let calls = 0
    await client.route(base + path, (route) => {
      if (route.request().method() !== method) return route.fallback()
      if (++calls !== 1) return route.continue()
      return route.fulfill({ status: 429, ...(retryAfter && { headers: { 'Retry-After': retryAfter } }),
        ...(json ? { json: { error: { code: 'room_code_rate_limited' } } } : { contentType: 'text/html', body: '<p>Too many requests</p>' }) })
    })
    return () => calls
  }
  const checkEntryLimit = async (dialog) => {
    const alert = dialog.getByRole('alert').filter({ hasText: 'Забагато спроб' })
    const status = dialog.getByRole('status').filter({ hasText: 'Забагато спроб' })
    await Promise.all([alert.waitFor(), status.waitFor()])
    check(await alert.innerText() === await status.innerText(), 'The alert and cooldown show the same retry delay')
  }
  const retry = async (client, calls, advance = 2_100, scope = routeFeedback(client)) => {
    const action = button(scope, 'Спробувати ще раз')
    await action.and(client.locator('button:disabled')).waitFor()
    check(calls() === 1, 'the refused request is not automatically repeated')
    await client.clock.fastForward(advance)
    await action.and(client.locator('button:enabled')).waitFor()
    check(calls() === 1, 'elapsed cooldown does not send a request')
    await action.click()
  }
  try {
    const owner = await tab()
    const guest = await tab()
    const receiver = await tab()
    const create = await tab()
    const initialRead = await tab()
    const directRoom = await tab()
    for (const client of [guest, receiver, create, initialRead, directRoom]) await client.clock.install()
    await request(owner, '/api/session')
    const { room, invitationUrl } = await request(owner, '/api/rooms', { name: 'Ingress fixture', displayName: 'Мая' })
    const sessionGet = await limitOnce(initialRead, '/api/session', 'GET', { json: true })
    await initialRead.goto(base)
    await retry(initialRead, sessionGet, 2_100, initialRead)
    await initialRead.getByRole('link', { name: 'Створити кімнату' }).waitFor()

    await directRoom.context().addCookies(await owner.context().cookies(base))
    let directWrites = 0
    directRoom.on('request', req => {
      if (req.url().startsWith(base + '/api/') && req.method() !== 'GET') directWrites++
    })
    const directSession = await limitOnce(directRoom, '/api/session', 'GET')
    await directRoom.goto(base + '/rooms/' + room.id)
    const sessionRetry = button(routeFeedback(directRoom), 'Спробувати ще раз')
    await sessionRetry.and(directRoom.locator('button:disabled')).waitFor()
    await directRoom.evaluate(() => {
      for (const name of ['focus', 'offline', 'online']) globalThis.dispatchEvent(new globalThis.Event(name))
    })
    await directRoom.clock.runFor(25)
    await retry(directRoom, directSession)
    await directRoom.waitForURL(base + '/rooms/' + room.id)
    await directRoom.getByRole('heading', { name: room.name, exact: true }).waitFor()
    await directRoom.getByRole('heading', { name: 'Поки немає витрат' }).waitFor()
    check(directSession() === 2 && directWrites === 0, 'the explicit retry enters the room without replaying writes')
    check(await button(directRoom, 'Мої розрахунки').count() === 0, 'the empty room has no settlement entry')

    const createSession = await limitOnce(create, '/api/session', 'POST')
    await create.goto(base + '/create')
    const form = create.getByRole('dialog', { name: 'Створити кімнату' })
    await form.getByRole('textbox', { name: 'Назва кімнати' }).fill('Збережена чернетка')
    await form.getByRole('textbox', { name: 'Як тебе називати?' }).fill('Іра')
    const createButton = button(form, 'Створити кімнату')
    await createButton.click()
    await createButton.and(create.locator('button:disabled')).waitFor()
    await checkEntryLimit(form)
    await create.clock.fastForward(2_100)
    check(createSession() === 1, 'creation is not automatically repeated')
    check(await form.getByRole('textbox', { name: 'Назва кімнати' }).inputValue() === 'Збережена чернетка', 'creation draft survives')
    await createButton.click()
    await create.waitForURL('**/rooms/*')

    const previews = await limitOnce(guest, '/api/invitations/preview', 'POST')
    const joins = await limitOnce(guest, '/api/invitations/join', 'POST', { json: true })
    await guest.goto(invitationUrl)
    await retry(guest, previews)
    const name = guest.getByRole('textbox', { name: 'Як тебе називати?' })
    await name.fill('Гість')
    const join = button(guest, 'Приєднатися')
    await join.click()
    await join.and(guest.locator('button:disabled')).waitFor()
    await checkEntryLimit(guest.getByRole('dialog'))
    await guest.clock.fastForward(2_100)
    check(joins() === 1 && await name.inputValue() === 'Гість', 'join draft survives without replay')
    await join.click()
    await guest.waitForURL(base + '/rooms/' + room.id)
    const detail = '/api/rooms/' + room.id
    const membership = (await (await guest.request.get(base + detail)).json()).room
    await request(guest, detail + '/membership', { action: 'leave', actorVersion: membership.membershipVersion, rosterVersion: membership.rosterVersion }, 200)
    const restores = await limitOnce(guest, '/api/invitations/restore', 'POST')
    await guest.goto(invitationUrl)
    const restore = button(guest, 'Повернутися як Гість')
    await restore.click()
    await checkEntryLimit(guest.getByRole('dialog'))
    await restore.and(guest.locator('button:disabled')).waitFor()
    await guest.clock.fastForward(2_100)
    check(restores() === 1, 'restore is not automatically repeated')
    await restore.click()
    await guest.waitForURL(base + '/rooms/' + room.id)

    const status = await owner.request.get(base + '/api/session')
    const { guestId } = await status.json()
    await owner.clock.install()
    const options = await limitOnce(owner, '/api/profile-access', 'GET', { retryAfter: '10' })
    const issues = await limitOnce(owner, '/api/profile-access', 'POST', { retryAfter: '10' })
    await owner.bringToFront()
    await owner.goto(base + '/rooms/' + room.id)
    await button(owner, 'Доступ до профілю').click()
    const refreshOptions = button(owner, 'Оновити стан сесій')
    await refreshOptions.and(owner.locator('button:disabled')).waitFor({ timeout: 8_000 }).catch(async (error) => {
      throw Error(`Options cooldown after ${options()} reads: ${await owner.getByRole('dialog').innerText()}`, { cause: error })
    })
    // Headless Chromium does not reliably synthesize visibility when switching tabs.
    await owner.evaluate(() => {
      const document = globalThis.document
      for (const state of ['hidden', 'visible']) {
        Object.defineProperty(document, 'visibilityState', { configurable: true, value: state })
        document.dispatchEvent(new globalThis.Event('visibilitychange'))
      }
      Reflect.deleteProperty(document, 'visibilityState')
    })
    check(await refreshOptions.isDisabled(), 'visibility changes keep the disabled refresh action during cooldown')
    await owner.evaluate(() => {
      const { navigator } = globalThis
      for (const online of [false, true]) {
        Object.defineProperty(navigator, 'onLine', { configurable: true, value: online })
        globalThis.dispatchEvent(new globalThis.Event(online ? 'online' : 'offline'))
      }
      Reflect.deleteProperty(navigator, 'onLine')
    })
    check(await refreshOptions.isDisabled(), 'reconnecting also keeps the disabled refresh action during cooldown')
    await owner.clock.fastForward(10_100)
    check(options() === 1 && issues() === 0, 'the cooldown triggers neither an options read nor link issuance')
    check(await refreshOptions.isEnabled() && await button(owner, /^Підключити пристрій/).isDisabled(),
      'the refresh becomes actionable after the deadline while connect still needs fresh capacity')
    await refreshOptions.click()
    await button(owner, /^Підключити пристрій/).click()
    const source = owner.getByRole('dialog', { name: 'Підключення пристрою' })
    await source.getByRole('alert').filter({ hasText: 'Забагато спроб' }).waitFor()
    const regenerate = source.getByRole('button', { name: /^Оновити посилання/ })
    await regenerate.and(owner.locator('button:disabled')).waitFor()
    await owner.clock.fastForward(10_100)
    check(issues() === 1, 'private-link issuance stays blocked until explicit retry')
    await regenerate.click()
    const url = await source.locator('code').textContent()
    const accessPreviews = await limitOnce(receiver, '/api/profile-access/preview', 'POST', { retryAfter: null })
    const redemptions = await limitOnce(receiver, '/api/profile-access/redeem', 'POST')
    await receiver.goto(url)
    await retry(receiver, accessPreviews, 60_100)
    const confirm = button(receiver, 'Підтвердити підключення')
    await confirm.click()
    await retry(receiver, redemptions)
    await confirm.waitFor()
    check(redemptions() === 1, 'retry previews and requires a second explicit confirmation')
    await confirm.click()
    await receiver.waitForURL(base + '/')
    const restored = await receiver.request.get(base + '/api/session')
    check(restored.ok() && (await restored.json()).guestId === guestId, 'an actual confirmation establishes the intended session')

    // Use the two actual room memberships to distinguish identities without exhausting the daily creation budget.
    const otherCode = (await (await create.request.get(base + '/api' + new globalThis.URL(create.url()).pathname + '/invitation')).json()).joinCode
    for (const [purpose, verification] of [['connect', 'same'], ['transfer', 'same'], ['transfer', 'changed'], ['connect', 'failed']]) {
      const source = await tab()
      const receiving = await tab()
      const originalCookie = await tab()
      await receiving.clock.install()
      const { guestId: sourceGuest } = await request(source, '/api/session')
      const { guestId: receiverGuest } = await request(receiving, '/api/session')
      const receiverRoom = 'Ingress fixture'
      await request(receiving, '/api/invitations/join', { token: new globalThis.URL(invitationUrl).hash.slice(1), displayName: purpose + ' ' + verification })
      await originalCookie.context().addCookies(await receiving.context().cookies(base))
      const credential = await source.request.post(base + '/api/profile-access', {
        data: { purpose }, headers: { Origin: base, 'X-Expected-Guest-Id': sourceGuest },
      })
      check(credential.status() === 201, 'source issued the private link')
      const { url, credentialId } = await credential.json()
      const sessionPath = base + '/api/session'
      const redeemPath = base + '/api/profile-access/redeem'
      const previewPath = base + '/api/profile-access/preview'
      let attempts = 0
      let writes = 0
      let previews = 0
      let expectedRoom = receiverRoom
      let expectedGuest = receiverGuest
      let confirmedReceiver
      receiving.on('request', (req) => { if (req.url() === previewPath) previews++ })
      receiving.on('response', (res) => { if (res.url() === redeemPath && res.ok()) writes++ })
      await receiving.route(redeemPath, async (route) => {
        const { receiver: context } = route.request().postDataJSON()
        check(context.kind === 'other-profile', 'confirmation recognizes the live unrelated profile')
        if (++attempts > 1) {
          check(context.proof === confirmedReceiver, 'fresh confirmation uses the verified receiving cookie')
          return route.continue()
        }
        confirmedReceiver = context.proof
        if (verification === 'changed') {
          const other = await tab()
          expectedGuest = (await request(other, '/api/session')).guestId
          expectedRoom = 'Збережена чернетка'
          await request(other, '/api/invitations/join', { code: otherCode, displayName: 'Оля' })
          await receiving.context().addCookies(await other.context().cookies(base))
        } else if (verification === 'failed') {
          await receiving.route(sessionPath, (read) => read.fulfill({ status: 503 }), { times: 1 })
        }
        return route.fulfill({ status: 429, headers: { 'Retry-After': '10' }, contentType: 'text/html', body: 'Too many requests' })
      })
      const sessionIs = async (client, guest) => {
        const res = await client.request.get(sessionPath)
        return res.ok() && (await res.json()).guestId === guest
      }
      await receiving.goto(url)
      const accept = button(receiving, purpose === 'connect' ? 'Підтвердити підключення' : 'Підтвердити перенесення')
      await receiving.getByText('Цей браузер перемкнеться з поточного профілю на профіль за посиланням.', { exact: true }).waitFor()
      await accept.click()
      await receiving.waitForURL(base + '/')
      await receiving.getByRole('link', { name: 'Увійти до кімнати: ' + expectedRoom, exact: true }).waitFor()
      check(attempts === 1 && writes === 0 && await sessionIs(receiving, expectedGuest) && await sessionIs(source, sourceGuest) &&
        await sessionIs(originalCookie, receiverGuest), 'refusal preserves the source, receiver and original session')
      const pending = await source.request.post(previewPath, { data: { token: new globalThis.URL(url).hash.slice(1) }, headers: { Origin: base } })
      check(pending.ok() && (await pending.json()).purpose === purpose, 'the refused redemption leaves the same credential valid')
      if (purpose === 'connect') {
        const state = await source.request.get(base + '/api/profile-access/status', { headers: {
          'X-Expected-Guest-Id': sourceGuest, 'X-Profile-Access-Credential-Id': credentialId,
        } })
        check(state.ok() && (await state.json()).state === 'pending', 'connect credential remains pending')
      }
      const fallback = routeFeedback(receiving)
      const retryAction = button(fallback, 'Спробувати ще раз')
      if (verification !== 'same') {
        await fallback.getByText(/Відкрий початкове приватне посилання ще раз/).waitFor()
        check(await retryAction.count() === 0 && !((await fallback.innerText()).includes(new globalThis.URL(url).hash)),
          'unverified receiver sees safe guidance without retaining or showing the link')
        continue
      }
      const validatedPreviews = previews
      await retry(receiving, () => attempts, 10_100)
      await accept.waitFor()
      check(previews === validatedPreviews + 1 && attempts === 1, 'explicit retry opens a fresh preview with no redemption')
      await receiving.getByText('Цей браузер перемкнеться з поточного профілю на профіль за посиланням.', { exact: true }).waitFor()
      await accept.click()
      await receiving.waitForURL(base + '/')
      check(attempts === 2 && writes === 1 && await sessionIs(receiving, sourceGuest) && await sessionIs(originalCookie, receiverGuest),
        'only separate confirmation redeems and switches profiles')
      check((await sessionIs(source, sourceGuest)) === (purpose === 'connect'), 'source session follows the selected access mode')
    }
    return { sessionRead: true, directRoomSession: true, createDraft: true, invitationPreviewJoinRestore: true, accessOptionsAndIssue: true,
      receiverPreviewAndRedeem: true, activeReceiverConnectAndTransfer: true, changedOrUnverifiedReceiverFallback: true,
      json429: true, nonJson429: true, fallbackDelay: true, noReplay: true }
  } finally {
    await Promise.all(contexts.map((context) => context.close()))
  }
}
