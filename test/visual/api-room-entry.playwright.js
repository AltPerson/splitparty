// Run with playwright-cli against a disposable migrated local Worker and D1 binding.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = []
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const role = (tab, kind, name) => tab.getByRole(kind, { name, exact: true })
  const heading = (tab, name) => role(tab, 'heading', name).waitFor()
  const post = (tab, path, data) => tab.request.post(base + path, { headers: { Origin: base }, data })
  const get = (tab, path) => tab.request.get(base + path)
  const makeTab = async (viewport = { width: 1440, height: 940 }) => {
    const context = await browser.newContext({ locale: 'uk-UA', viewport })
    contexts.push(context)
    context.setDefaultTimeout(12_000)
    return context.newPage()
  }
  const create = async (tab, name, person) => {
    await role(tab, 'link', 'Створити кімнату').click()
    await role(tab, 'textbox', 'Назва кімнати').fill(name)
    await role(tab, 'textbox', 'Як тебе називати?').fill(person)
    await role(tab, 'button', 'Створити кімнату').click()
  }
  const enterCode = async (tab, code) => {
    await role(tab, 'textbox', 'Є код кімнати?').fill(code)
    await role(tab, 'button', 'Приєднатися до кімнати').click()
  }
  const newName = async (tab, name) => {
    const createProfile = role(tab, 'radio', 'Створити свій профіль')
    if (await createProfile.count()) await createProfile.check()
    await role(tab, 'textbox', 'Як тебе називати?').fill(name)
    await role(tab, 'button', 'Приєднатися').click()
  }
  const inviteLink = async (tab, url) => {
    try { await tab.goto(url) }
    catch { throw new Error('Invitation link navigation failed') }
  }
  async function checkInvitationRefresh(owner, dialog, endpoint, link) {
    const credentials = dialog.locator('.invite-code, .invite-preview, .share-qr')
    await owner.evaluate(() => {
      const document = globalThis.document
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
      document.dispatchEvent(new globalThis.Event('visibilitychange'))
    })
    await dialog.getByText('Завантажуємо запрошення…').waitFor()
    check(await credentials.count() === 0, 'Hiding the tab removes the invitation')

    let reads = 0
    const release = Promise.withResolvers()
    const intercept = async route => {
      reads++
      if (reads > 1) return route.continue()
      const response = await route.fetch()
      await release.promise
      await route.fulfill({ response, json: { ...await response.json(), joinCode: 'invalid' } })
    }
    await owner.route(endpoint, intercept)
    try {
      await Promise.all([
        owner.waitForRequest(endpoint),
        owner.evaluate(() => {
          const document = globalThis.document
          Reflect.deleteProperty(document, 'visibilityState')
          document.dispatchEvent(new globalThis.Event('visibilitychange'))
          globalThis.dispatchEvent(new globalThis.Event('focus'))
          globalThis.dispatchEvent(new globalThis.Event('online'))
        }),
      ])
      check(await credentials.count() === 0, 'Credentials stay hidden during refresh')
      release.resolve()
      await dialog.getByRole('alert').waitFor()
      check(reads === 1 && await credentials.count() === 0, 'One refresh rejects an invalid invitation without exposing it')
      await role(dialog, 'button', 'Спробувати ще раз').click()
      await dialog.locator('.invite-preview code').waitFor()
      check(reads === 2 && await dialog.locator('.invite-preview code').innerText() === link,
        'Explicit retry reads the issued invitation once')
    } finally {
      release.resolve()
      await owner.unroute(endpoint, intercept)
    }
  }
  const roomName = 'Кімната API'
  try {
    const owner = await makeTab()
    const guest = await makeTab({ width: 390, height: 844 })
    const linkGuest = await makeTab({ width: 320, height: 640 })
    const outsider = await makeTab()
    let sessionWrites = 0
    owner.on('request', (request) => {
      if (new globalThis.URL(request.url()).pathname === '/api/session' && request.method() === 'POST') sessionWrites++
    })
    await owner.goto(base)
    await heading(owner, 'Спільні витрати з друзями')
    check((await get(owner, '/api/session')).status() === 401 && sessionWrites === 0, 'Opening the landing page must not issue a session')
    await create(owner, roomName, 'Іра')
    await heading(owner, roomName)
    check(sessionWrites === 1, 'The organizer creates one session')
    const roomUrl = new globalThis.URL(owner.url())
    check(/^\/rooms\/[0-9a-f-]{36}$/.test(roomUrl.pathname), 'Creation navigates to a persistent room')
    const roomApi = '/api' + roomUrl.pathname
    const created = await (await get(owner, roomApi)).json()
    check(created.room.isOrganizer && created.participants[0].displayName === 'Іра', 'Organizer identity and roster come from D1')
    const profile = await post(owner, roomApi + '/participants', { displayName: 'Софія' })
    check(profile.status() === 201, 'Create one real unclaimed profile through the organizer API')
    await role(owner, 'button', 'Запросити друзів').click()
    const dialog = role(owner, 'dialog', 'Запросити друзів')
    await dialog.locator('.invite-code code').waitFor()
    const code = await dialog.locator('.invite-code code').innerText()
    const issued = await (await get(owner, roomApi + '/invitation')).json()
    const groupedCode = /^[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$/
    check(groupedCode.test(code) && code === issued.joinCode, 'Displayed code exactly matches the grouped API code')
    const link = await dialog.locator('.invite-preview code').innerText()
    const issuedInvitation = new globalThis.URL(issued.invitationUrl)
    const invitation = new globalThis.URL(link)
    check(issuedInvitation.origin === base && issuedInvitation.pathname === '/join' && !issuedInvitation.search
      && issuedInvitation.hash.length === 44, 'API issues a same-origin invitation with a fragment-only credential')
    check(invitation.origin === issuedInvitation.origin && invitation.pathname === issuedInvitation.pathname
      && invitation.search === '?lang=uk' && invitation.hash === issuedInvitation.hash,
      'Displayed invitation adds the Ukrainian locale and preserves the exact issued fragment')
    await owner.evaluate(() => {
      Object.defineProperty(globalThis.navigator.clipboard, 'writeText', {
        configurable: true, value: () => Promise.reject(new Error('Clipboard denied')),
      })
    })
    await role(owner, 'button', 'Скопіювати код').click()
    await dialog.getByRole('status').filter({ hasText: 'Виділи код і скопіюй вручну' }).waitFor()
    check(await dialog.locator('.invite-code code').innerText() === code, 'Denied copy keeps the code selectable')
    await owner.evaluate(() => { delete globalThis.navigator.clipboard.writeText })
    await owner.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
    await role(owner, 'button', 'Скопіювати код').click()
    await dialog.getByRole('status').filter({ hasText: 'Код скопійовано' }).waitFor()
    const copied = await owner.evaluate(() => globalThis.navigator.clipboard.readText())
    check(groupedCode.test(copied) && copied === issued.joinCode, 'Clipboard exactly matches the grouped API code')
    await role(owner, 'button', 'Скопіювати посилання').click()
    await dialog.getByRole('status').filter({ hasText: 'Посилання скопійовано' }).waitFor()
    check(await owner.evaluate(() => globalThis.navigator.clipboard.readText()) === link, 'Copy link writes the displayed localized URL')
    await owner.evaluate(() => globalThis.navigator.clipboard.writeText(''))

    await checkInvitationRefresh(owner, dialog, base + roomApi + '/invitation', link)

    // Both write failures refresh successfully. Only the 404 then retires the fresh roster.
    for (const [status, reason] of [[409, 'profile_unavailable'], [404, 'invitation_or_profile_not_found']]) {
      const visitor = await makeTab()
      await visitor.goto(base)
      await enterCode(visitor, code)
      const profile = role(visitor, 'radio', 'Софія Вільний')
      await profile.check()
      let attempts = 0
      await visitor.route(base + '/api/invitations/join', route => {
        attempts++
        return route.fulfill({ status, json: { error: { code: reason } } })
      })
      const refreshed = visitor.waitForResponse(base + '/api/invitations/preview')
      await role(visitor, 'button', 'Приєднатися як Софія').click()
      check((await refreshed).status() === 200, 'Fresh roster succeeds after conflict')
      await visitor.locator('dialog[open] button[aria-label="Закрити вікно"]:enabled').waitFor()
      check(attempts === 1 && await profile.count() === (status === 409 ? 1 : 0), 'Roster follows write failure precedence')
      check(await role(visitor, 'button', 'Оновити запрошення').count() === 0, 'Successful refresh offers no retry')
    }

    await guest.goto(base)
    await enterCode(guest, 'invalid')
    await guest.getByRole('alert').filter({ hasText: 'Введи код із 8 символів' }).waitFor()
    check((await get(guest, '/api/session')).status() === 401, 'Malformed code does not create a session')
    await enterCode(guest, code)
    await heading(guest, 'Приєднатися до кімнати')
    check(new globalThis.URL(guest.url()).pathname === '/join' && !new globalThis.URL(guest.url()).hash && !new globalThis.URL(guest.url()).search, 'Code does not enter the URL')
    check(!((await guest.locator('body').innerText()).includes(invitation.hash.slice(1))), 'Code entrant never sees the long token')
    await guest.goBack()
    await heading(guest, 'Спільні витрати з друзями')
    await guest.goForward()
    await heading(guest, 'Приєднатися до кімнати')
    await role(guest, 'radio', 'Софія Вільний').waitFor()
    check(await guest.evaluate(code => {
      const state = JSON.stringify(globalThis.history.state)
      return !state.includes(code) && !state.includes(code.replace('-', ''))
    }, code), 'The code stays in memory outside history state')
    await guest.reload()
    await guest.getByRole('alert').filter({ hasText: 'Відкрий запрошення або введи код кімнати' }).waitFor()
    await guest.waitForURL(base + '/')
    await enterCode(guest, code)
    await heading(guest, 'Приєднатися до кімнати')
    await newName(guest, 'Софія')
    await guest.getByRole('alert').filter({ hasText: 'уже створено й він вільний' }).waitFor()
    check(await role(guest, 'textbox', 'Як тебе називати?').inputValue() === 'Софія', 'Name conflict preserves the draft')
    await role(guest, 'radio', 'Софія Вільний').check()
    await role(guest, 'button', 'Приєднатися як Софія').click()
    await guest.waitForURL((url) => url.pathname === roomUrl.pathname)
    await heading(guest, roomName)
    check(new globalThis.URL(guest.url()).pathname === roomUrl.pathname, 'Code joins the organizer’s persistent room')
    check((await get(guest, roomApi + '/invitation')).status() === 200, 'A claimed guest can retrieve the invitation')
    check(await role(guest, 'button', 'Запросити друзів').count() === 1, 'Guest shell shows the invitation')

    await inviteLink(linkGuest, link)
    await heading(linkGuest, 'Приєднатися до кімнати')
    check((await get(linkGuest, '/api/session')).status() === 200, 'Direct preview establishes the guest session')
    check(await role(linkGuest, 'radio', 'Софія Вільний').count() === 0, 'Claimed profiles disappear from later previews')
    await newName(linkGuest, 'СОФІЯ')
    const conflict = linkGuest.getByRole('alert').filter({ hasText: 'Додай прізвище або нікнейм' })
    await conflict.waitFor()
    check(await conflict.locator('bdi').innerText() === 'Софія' &&
      await role(linkGuest, 'textbox', 'Як тебе називати?').inputValue() === 'СОФІЯ',
      'A claimed name identifies the existing participant and preserves the typed draft')
    check(await role(linkGuest, 'radio', 'Софія Вільний').count() === 0, 'A conflict cannot offer a claimed profile')
    await newName(linkGuest, 'Мая')
    await linkGuest.waitForURL((url) => url.pathname === roomUrl.pathname)
    await heading(linkGuest, roomName)
    check(!new globalThis.URL(linkGuest.url()).hash, 'Successful join removes the invitation token from the current URL')

    for (const tab of [owner, guest, linkGuest]) {
      const before = await (await get(tab, '/api/session')).json()
      await tab.reload()
      await heading(tab, roomName)
      const after = await (await get(tab, '/api/session')).json()
      check(before.guestId === after.guestId, 'Reload restores the existing guest identity')
      await role(tab, 'button', 'Доступ до профілю').waitFor()
      await tab.getByRole('button', { name: /^Люди,/ }).click()
      const roster = role(tab, 'dialog', 'Люди')
      await roster.waitFor()
      check(await role(roster, 'button', 'Доступ до профілю').count() === 0, 'Profile access belongs in the header')
      check(await roster.locator('li').count() === 3, 'Independent guests retrieve the same three-person roster')
      check(await roster.evaluate((node) => node.scrollWidth <= node.clientWidth + 1), 'Roster fits the scenario viewport')
      await tab.keyboard.press('Escape')
      check(!(await tab.locator('main').innerText()).includes('Вихідні в Карпатах'), 'Live rooms never show a fixture')
    }
    await guest.goto(base)
    await role(guest, 'link', 'Увійти до кімнати: ' + roomName).waitFor()
    await enterCode(guest, code)
    await heading(guest, roomName)

    await outsider.goto(roomUrl.href)
    await outsider.getByRole('alert').filter({ hasText: 'Сесія більше не діє' }).waitFor()
    check((await get(outsider, '/api/session')).status() === 401, 'Direct protected navigation never creates a new identity')
    await outsider.goto(base)
    await create(outsider, 'Чужа кімната', 'Назар')
    await heading(outsider, 'Чужа кімната')
    const foreignPath = new globalThis.URL(outsider.url()).pathname
    const secondInvitation = await (await get(outsider, '/api' + foreignPath + '/invitation')).json()
    await outsider.goto(roomUrl.href)
    await outsider.getByRole('alert').filter({ hasText: 'Кімната недоступна для цієї сесії' }).waitFor()
    check(await outsider.getByText(roomName, { exact: true }).count() === 0, 'An authenticated nonmember sees no private room data')
    check((await get(outsider, roomApi)).status() === 404, 'Worker scopes room details to membership')

    await guest.goto(base)
    await enterCode(guest, secondInvitation.joinCode)
    await newName(guest, 'Софія')
    await heading(guest, 'Чужа кімната')
    check((await get(guest, '/api' + foreignPath)).status() === 200, 'The guest can join another room')
    await guest.goto(base)
    await create(guest, 'Інша кімната', 'Софія')
    await heading(guest, 'Інша кімната')
    const secondPath = new globalThis.URL(guest.url()).pathname
    check(secondPath !== foreignPath && secondPath !== roomUrl.pathname, 'A guest with a foreign membership can open their own room')
    check(await guest.getByText(roomName, { exact: true }).count() === 0, 'Navigating between memberships does not show the first room')
    const removedSecond = await post(guest, '/api' + secondPath + '/delete')
    check(removedSecond.status() === 200, 'Organizer deletes their second room')
    await guest.goto(base)
    const memberships = guest.getByRole('region', { name: 'Мої кімнати' })
    await role(memberships, 'link', 'Увійти до кімнати: ' + roomName).waitFor()
    const activeRow = memberships.locator('li').filter({ hasText: roomName })
    check(await activeRow.locator('.room-badge').innerText() === 'Відкрита' &&
      await activeRow.getByRole('link').count() === 1, 'Active entry shows its badge and one entry shortcut')
    check(await memberships.getByText('Інша кімната', {exact:true}).count() === 0,'Deleted room is absent from memberships')
    check((await get(guest,'/api'+secondPath)).status()===404,'Deleted room detail is inaccessible')
    await guest.screenshot({ path: 'my-rooms-badges-390.png' })
    await owner.goto(base)
    await role(owner, 'link', 'Увійти до кімнати: ' + roomName).waitFor()
    check(await role(owner, 'link', 'Створити кімнату').count()===0, 'Landing omits duplicate open action')
    await owner.goto(base+'/create')
    const backToOwned = role(owner, 'link', 'Відкрити кімнату · ' + roomName)
    await backToOwned.waitFor()
    check(await role(owner, 'button', 'Створити кімнату').isDisabled(), 'The creation dialog blocks a second owned room')
    await backToOwned.click()
    await heading(owner, roomName)

    await guest.context().clearCookies()
    await guest.goto(roomUrl.href)
    await guest.getByRole('alert').filter({ hasText: 'Сесія більше не діє' }).waitFor()
    check(await guest.getByText(roomName, { exact: true }).count() === 0, 'A lost identity cannot restore cached room data')

    const removed = await post(owner, roomApi + '/delete')
    check(removed.status() === 200 && (await removed.json()).purgePending === false, 'The original room was physically removed')
    await linkGuest.goto(base)
    await role(linkGuest, 'link', 'Створити кімнату').waitFor()
    check(await role(linkGuest, 'link', 'Увійти до кімнати: ' + roomName).count() === 0, 'Deleted room no longer appears in memberships')
    await enterCode(linkGuest, secondInvitation.joinCode)
    await heading(linkGuest, 'Приєднатися до кімнати')
    await newName(linkGuest, 'Мая')
    await heading(linkGuest, 'Чужа кімната')
    check((await get(linkGuest, '/api' + foreignPath)).status() === 200, 'Deletion of an earlier room does not block a different invitation')

    // Run last because previews also advance the shared per-minute bucket.
    const unknown = code === '0000-0000' ? '1111-1111' : '0000-0000'
    // Use the same fresh minute for the API setup and the real form. The test
    // Worker isolates this clock per request, even across a wall-clock rollover.
    const preview = base + '/api/invitations/preview'
    const seconds = Math.floor(Date.now() / 60_000) * 60 + 70
    const clock = { 'X-Test-Capacity': '1', 'X-Test-Session-Clock': String(seconds) }
    const attempt = () => outsider.request.post(preview, { headers: { Origin: base, ...clock }, data: { code: unknown } })
    for (let index = 0; index < 12; index++) {
      check((await attempt()).status() === 404, 'Unknown code returns the same not-found response')
    }
    const limited = await attempt()
    check(limited.status() === 429 && limited.headers()['retry-after'] === '50', 'Worker reports the remaining window')
    await outsider.goto(base)
    await outsider.route(preview, route => route.continue({ headers: { ...route.request().headers(), ...clock } }))
    const response = outsider.waitForResponse(preview)
    await enterCode(outsider, unknown)
    const denied = await response
    check(denied.status() === 429 && denied.headers()['retry-after'] === '50', 'Form shares the same retry window')
    await outsider.getByRole('alert').filter({ hasText: 'Забагато спроб' }).waitFor()
    check(await role(outsider, 'button', 'Приєднатися до кімнати').isDisabled(), 'The form respects the Retry-After delay')

    return { realWorker: true, sameRoster: true, codeAndLink: true, identityRestoration: true, isolation: true, ownedAndForeign: true, multipleForeignRooms: true, retryAfter: true }
  } finally {
    await Promise.all(contexts.map((context) => context.close()))
  }
}
