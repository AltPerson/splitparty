// Run from an artifact directory with node_modules linked to the repository's installed dependencies.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = []
  const preview = globalThis.process.env.VITE_LANGUAGE_PREVIEW === '1'
  // The footer popover is behind the modal. Exercise its handler while the invitation stays open.
  const switchLanguage = (target, name) => target.getByRole('button', { name, exact: true, includeHidden: true })
    .evaluate(button => button.click())
  const decoder = 'node_modules/jsqr/dist/jsQR.js'
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true })
  async function tab(width) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, hasTouch: width === 390,
      bypassCSP: true, reducedMotion: 'reduce', locale: 'uk-UA' })
    contexts.push(context)
    context.setDefaultTimeout(12_000)
    return context.newPage()
  }
  async function request(target, path, status, method = 'GET', data) {
    const response = await target.request.fetch(base + path, { method, data, headers: { Origin: base } })
    check(response.status() === status, 'Unexpected response for ' + path + ': ' + response.status())
    return status === 204 ? undefined : response.json()
  }
  async function decode(target, qr, expected) {
    await qr.waitFor()
    if (!await target.evaluate(() => typeof globalThis.jsQR === 'function')) await target.addScriptTag({ path: decoder })
    const bytes = (await qr.screenshot()).toString('base64')
    const decoded = await target.evaluate(async (png) => {
      const image = new globalThis.Image()
      image.src = 'data:image/png;base64,' + png
      await image.decode()
      const canvas = globalThis.document.createElement('canvas')
      canvas.width = image.width
      canvas.height = image.height
      const ctx = canvas.getContext('2d')
      ctx.drawImage(image, 0, 0)
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      if (!data.slice(0, 3).every((color) => color === 255)) throw new Error('Quiet-zone corner must be white')
      return globalThis.jsQR(data, canvas.width, canvas.height)?.data
    }, bytes)
    check(decoded === expected, 'Decoded QR must exactly match issued URL and fragment')
    return decoded
  }
  async function accessDialog(target) {
    await role(target, 'button', 'Доступ до профілю').click()
    return role(target, 'dialog', 'Доступ до профілю')
  }
  async function issueAfterRefusal(target, dialog, endpoint) {
    const create = role(dialog, 'button', 'Створити посилання')
    const release = Promise.withResolvers()
    let writes = 0
    const intercept = async route => {
      writes++
      if (writes > 1) return route.continue()
      await release.promise
      await route.fulfill({ status: 409, json: { error: { code: 'profile_invite_unavailable' } } })
    }
    await target.route(endpoint, intercept)
    try {
      await Promise.all([target.waitForRequest(endpoint), create.click()])
      await target.keyboard.press('Escape')
      check(await create.isDisabled() && await role(dialog, 'button', 'Закрити вікно').isDisabled(),
        'Issuing the link prevents resubmission and dismissal')
      release.resolve()
      const alert = dialog.getByRole('alert').filter({ hasText: 'Для цього профілю вже не можна створити запрошення.' })
      await alert.waitFor()
      check(await dialog.locator('.share-qr, .invite-preview').count() === 0 && writes === 1,
        'A refusal exposes no credentials and does not replay the request')

      const [response] = await Promise.all([target.waitForResponse(endpoint), create.click()])
      check(response.status() === 201 && writes === 2, 'One explicit retry issues the invitation')
      await dialog.locator('.invite-preview code').waitFor()
      check(await alert.count() === 0, 'Successful retry clears the refusal')
      return (await response.json()).invitationUrl
    } finally {
      release.resolve()
      await target.unroute(endpoint, intercept)
    }
  }
  async function verifyShare(target, dialog, issued, language) {
    const en = language === 'en'
    const original = new globalThis.URL(issued)
    check(original.search === '', 'API credential must not contain a query')
    const expected = original.origin + original.pathname + '?lang=' + language + original.hash
    const qr = role(dialog, 'img', en ? 'Invitation QR code' : 'QR-код запрошення')
    check(await dialog.locator('.invite-preview code').innerText() === expected, 'Visible URL has the wrong locale or token')
    await decode(target, qr, expected)
    await target.evaluate(() => {
      Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true,
        value: { writeText: async (text) => { globalThis.copiedInvitation = text } } })
    })
    await role(dialog, 'button', en ? 'Copy link' : 'Скопіювати посилання').click()
    await target.waitForFunction((value) => globalThis.copiedInvitation === value, expected)
    return expected
  }
  try {
    const [owner, member, receiver, failing] = await Promise.all([tab(1440), tab(390), tab(320), tab(390)])
    for (const target of [owner, member, failing]) await request(target, '/api/session', 201, 'POST')
    const { room, invitationUrl, joinCode } = await request(owner, '/api/rooms', 201, 'POST', { name: 'Карпати', displayName: 'Максим' })
    const root = '/api/rooms/' + room.id
    await request(owner, root + '/participants', 201, 'POST', { displayName: 'Іра' })
    await request(member, '/api/invitations/join', 201, 'POST', { code: joinCode, displayName: 'Мая' })
    await request(failing, '/api/invitations/join', 201, 'POST', { code: joinCode, displayName: 'Оля' })
    const roomHref = base + '/rooms/' + room.id

    const requests = []
    member.on('request', (entry) => requests.push({ url: entry.url(), body: entry.postData() }))
    const sourceStatus = []
    const sourceWrites = []
    owner.on('response', (response) => {
      if (new globalThis.URL(response.url()).pathname === '/api/session/status') sourceStatus.push(response.status())
    })
    owner.on('request', (request) => {
      if (new globalThis.URL(request.url()).pathname === '/api/session' && request.method() !== 'GET') sourceWrites.push(request.method())
    })
    await member.goto(roomHref)
    await role(member, 'button', 'Запросити друзів').click()
    const invite = role(member, 'dialog', 'Запросити друзів')
    check(await role(member, 'button', 'Закрити кімнату').count() === 0, 'Member may share without closure permission')
    const inviteQR = role(invite, 'img', 'QR-код запрошення')
    let decodedInvite = await verifyShare(member, invite, invitationUrl, 'uk')
    if (preview) {
      await switchLanguage(member, 'English')
      decodedInvite = await verifyShare(member, role(member, 'dialog', 'Invite friends'), invitationUrl, 'en')
      await switchLanguage(member, 'Українська')
      await invite.waitFor()
    }
    await invite.screenshot({ path: 'invitation-390.png', mask: [inviteQR, invite.locator('.invite-preview, .invite-code')] })
    const bounds = await inviteQR.boundingBox()
    check(bounds.width <= 224 && bounds.width === bounds.height, 'QR fits narrow dialog and stays square')
    check(requests.every(({ url, body }) => new globalThis.URL(url).origin === base &&
      !url.includes(new globalThis.URL(invitationUrl).hash.slice(1)) && !body?.includes(new globalThis.URL(invitationUrl).hash.slice(1))),
    'Rendering and decoding issue no request with the secret')
    await member.keyboard.press('Escape')
    await invite.waitFor({ state: 'hidden' })
    check(await role(member, 'button', 'Запросити друзів').evaluate((node) => globalThis.document.activeElement === node), 'Invitation restores focus')
    await role(member, 'button', 'Запросити друзів').click()
    await invite.waitFor()
    await member.touchscreen.tap(195, 2)
    await invite.waitFor({ state: 'hidden' })

    await receiver.addInitScript(() => globalThis.localStorage.setItem('splitparty-language', 'uk'))
    const inviteRequests = []
    receiver.on('request', (entry) => {
      if (entry.isNavigationRequest()) inviteRequests.push(entry.url())
    })
    await receiver.goto(decodedInvite)
    await role(receiver, 'heading', 'Уже в кімнаті · 4').waitFor()
    const inviteToken = new globalThis.URL(invitationUrl).hash.slice(1)
    check(inviteRequests.length > 0 && inviteRequests.every((url) => !url.includes(inviteToken)),
      'Browser sent the fragment in an HTTP navigation')
    check(await receiver.evaluate(() => globalThis.document.documentElement.lang) === 'uk', 'Sender language overrode recipient preference')
    await role(receiver, 'radio', 'Іра Вільний').check()
    const createProfile = receiver.locator('.join-new-profile')
    const spacing = await createProfile.evaluate((node) =>
      node.getBoundingClientRect().top - node.previousElementSibling.getBoundingClientRect().bottom)
    check(spacing >= 6, 'Creating a new profile is visually separated from the prepared profile')
    check(await role(receiver, 'button', 'Приєднатися як Іра').isEnabled(), 'Explicit claim action names selected profile')
    await role(receiver, 'dialog', 'Приєднатися до кімнати').screenshot({ path: 'join-preview-320.png' })

    await failing.route(/\/assets\/esm-[^/]+\.js$/, (route) => route.abort())
    await failing.goto(roomHref)
    await role(failing, 'button', 'Запросити друзів').click()
    await failing.getByRole('status').filter({ hasText: 'QR-код недоступний' }).waitFor()
    check(await role(failing, 'button', 'Скопіювати посилання').isEnabled(), 'Lazy QR failure keeps copy available')
    await failing.keyboard.press('Escape')
    const failedQrPolls = []
    failing.on('request', request => {
      if (new globalThis.URL(request.url()).pathname === '/api/session/status') failedQrPolls.push(request.method())
    })
    await role(await accessDialog(failing), 'button', /^Перенести доступ/).click()
    const copyOnlyTransfer = role(failing, 'dialog', 'Перенесення доступу')
    await copyOnlyTransfer.getByRole('status').filter({ hasText: 'QR-код недоступний' }).waitFor()
    check(await role(copyOnlyTransfer, 'button', 'Скопіювати посилання').isEnabled(), 'Private fallback preserves copy')
    await failing.waitForTimeout(1200)
    check(failedQrPolls.length === 0, 'Copy-only private dialog does not poll without a rendered QR')
    await failing.keyboard.press('Escape')

    await owner.goto(roomHref)
    const modes = await accessDialog(owner)
    const transfer = role(owner, 'dialog', 'Перенесення доступу')
    const privateQR = role(transfer, 'img', 'QR-код перенесення доступу')
    check(await privateQR.count() === 0, 'No private QR before explicit issuance')
    const issue = role(modes, 'button', /^Перенести доступ/)
    await issue.click()
    const firstURL = await transfer.locator('.invite-preview code').textContent()
    await decode(owner, privateQR, firstURL)
    const refresh = role(transfer, 'button', 'Оновити посилання')
    check(await refresh.isDisabled(), 'Regeneration waits a minute')
    await privateQR.waitFor({ state: 'hidden', timeout: 65_000 })
    check(await transfer.locator('code').count() === 0, 'Expired QR and address both disappear')
    await refresh.click({ timeout: 65_000 })
    await transfer.locator('.invite-preview code').filter({ hasNotText: firstURL }).waitFor({ state: 'attached' })
    const replacement = await transfer.locator('.invite-preview code').textContent()
    check(replacement !== firstURL, 'Replacement updates the private URL')
    const decodedRecovery = await decode(owner, privateQR, replacement)
    const live = await owner.request.get(base + '/api/session')
    check(live.status() === 200, 'Source has a live session before confirmation')
    await transfer.screenshot({ path: 'recovery-transfer-1440.png', mask: [privateQR, transfer.locator('.invite-preview')], maskColor: '#e9ebef' })
    check(requests.every(({ url, body }) => !url.includes(new globalThis.URL(replacement).hash.slice(1)) &&
      !body?.includes(new globalThis.URL(replacement).hash.slice(1))), 'Other browser does not receive private secret')

    let redemptions = 0
    receiver.on('request', (entry) => { if (new globalThis.URL(entry.url()).pathname === '/api/profile-access/redeem') redemptions++ })
    await receiver.goto(decodedRecovery)
    const confirmation = role(receiver, 'dialog', 'Відновити доступ')
    await confirmation.screenshot({ path: 'recovery-confirmation-320.png' })
    check(redemptions === 0, 'Scan navigation does not redeem the credential')
    await receiver.mouse.click(160, 2)
    await receiver.waitForURL((url) => url.pathname === '/' && !url.hash)
    check(redemptions === 0, 'Cancel does not redeem the credential')
    check((await owner.request.get(base + '/api/session')).status() === 200, 'Cancel leaves the source session valid')
    await receiver.goto(decodedRecovery)
    await role(confirmation, 'button', 'Підтвердити перенесення').click()
    await receiver.waitForURL((url) => url.pathname === '/' && !url.hash)
    await role(receiver, 'link', 'Увійти до кімнати: Карпати').waitFor()
    check(redemptions === 1, 'Only explicit confirmation redeems')
    await owner.waitForURL((url) => url.pathname === '/' && !url.hash)
    await owner.getByRole('alert').filter({ hasText: 'Доступ на цьому пристрої завершено.' }).waitFor()
    await owner.screenshot({ path: 'recovery-source-ended-1440.png' })
    check(sourceStatus.includes(200) && sourceStatus.includes(401) && sourceWrites.length === 0,
      'Source polling observes one revoked session without issuing or deleting a session')
    check(await privateQR.count() === 0 && await owner.getByRole('link', { name: 'Увійти до кімнати: Карпати' }).count() === 0,
      'Source clears the QR and its private room UI')
    check(!requests.some(({ url }) => new globalThis.URL(url).pathname === '/api/session/status'), 'Public invitation never polls')
    await request(owner, '/api/session', 401)
    await request(member, '/api/session', 200)

    const infoResponse = await receiver.request.get(base + root, { headers: { 'X-SplitParty-Finance': 'expense-allocation-v4' } })
    check(infoResponse.ok(), 'Organizer cannot read room after recovery')
    const info = await infoResponse.json()
    const freeProfile = info.participants.find((person) => person.displayName === 'Іра')
    const headers = { Origin: base, 'X-SplitParty-Finance': 'expense-allocation-v4',
      'X-Membership-Version': String(info.room.membershipVersion), 'X-Roster-Version': String(info.room.rosterVersion) }
    const saved = await receiver.request.post(base + root + '/expenses', {
      headers: await financeHeaders(receiver, base, root + '/expenses', 'POST'),
      data: { description: 'Чай', payerId: info.room.participantId, consumerIds: [info.room.participantId, freeProfile.id], amount: 10000 } })
    check(saved.status() === 201, 'Could not create a disposable expense for profile invitation')
    const { expense } = await saved.json()
    const settled = await receiver.request.post(base + root + '/settlements', { headers,
      data: { confirmed: true, selection: [{ expenseId: expense.id, expectedRevision: expense.revision }] } })
    check(settled.status() === 201, 'Could not finalize a disposable room for profile invitation')
    await receiver.setViewportSize({ width: 1440, height: 900 })
    await receiver.goto(roomHref)
    await receiver.getByRole('button', { name: /^Люди,/ }).click()
    await role(receiver, 'button', 'Запросити · Іра').click()
    const profileInvite = role(receiver, 'dialog', 'Одноразове запрошення')
    const profileUrl = await issueAfterRefusal(receiver, profileInvite, base + root + '/profile-invitation')
    let localizedProfile = await verifyShare(receiver, profileInvite, profileUrl, 'uk')
    if (preview) {
      await switchLanguage(receiver, 'English')
      localizedProfile = await verifyShare(receiver, role(receiver, 'dialog', 'One-time invitation'), profileUrl, 'en')
    }
    await receiver.keyboard.press('Escape')
    await receiver.getByRole('dialog', { name: /Одноразове запрошення|One-time invitation/ }).waitFor({ state: 'hidden' })
    await receiver.getByRole('button', { name: /^(Запросити|Invite) · Іра$/ }).click()
    const reopened = receiver.getByRole('dialog', { name: /Одноразове запрошення|One-time invitation/ })
    await reopened.getByRole('button', { name: /^(Створити посилання|Create link)$/ }).waitFor()
    check(await reopened.locator('.share-qr, .invite-preview').count() === 0, 'Reopening clears the previous credential')

    const claimant = await tab(390)
    await claimant.addInitScript(() => globalThis.localStorage.setItem('splitparty-language', 'uk'))
    await claimant.goto(localizedProfile)
    const claim = role(claimant, 'button', 'Приєднатися як Іра')
    await claim.waitFor()
    check(await claimant.evaluate(() => globalThis.document.documentElement.lang) === 'uk', 'Profile link overrode recipient preference')
    await claim.click()
    await claimant.waitForURL(roomHref)

    await request(receiver, root + '/delete', 200, 'POST')

    // Map a synthetic long HTTPS origin entirely to the local built app.
    const longOrigin = 'https://' + ['a'.repeat(61), 'b'.repeat(61), 'c'.repeat(61), 'd'.repeat(61), 'test'].join('.') + ':8443'
    const long = await tab(320)
    await request(long, '/api/session', 201, 'POST')
    const seeded = await request(long, '/api/rooms', 201, 'POST', { name: 'QR', displayName: 'Іра' })
    const roomPath = '/rooms/' + seeded.room.id
    const sharePath = '/api' + roomPath + '/invitation'
    const issued = await request(long, sharePath, 200)
    const invitationUrlForOrigin = issued.invitationUrl.replace(base, longOrigin)
    await long.route(longOrigin + '/**', async route => {
      const { pathname, search } = new globalThis.URL(route.request().url())
      // Replay only the verified invitation on reopen, with the browser offline.
      if (pathname === sharePath) return route.fulfill({ json: { ...issued, invitationUrl: invitationUrlForOrigin } })
      const response = await long.request.get(base + pathname + search, {
        headers: { 'X-SplitParty-Finance': 'expense-allocation-v4' },
      })
      await route.fulfill({ response })
    })
    await long.goto(longOrigin + roomPath)
    async function openLongShare() {
      await role(long, 'button', 'Запросити друзів').click()
    }
    await openLongShare()
    const longDialog = role(long, 'dialog', 'Запросити друзів')
    const longURL = await longDialog.locator('.invite-preview code').innerText()
    check(longURL === invitationUrlForOrigin.replace('/join#', '/join?lang=uk#') && longURL.startsWith(longOrigin) && longURL.length > 270, 'Room renders a long, synthetic origin')
    const longQR = role(longDialog, 'img', 'QR-код запрошення')
    await decode(long, longQR, longURL)
    await long.keyboard.press('Escape')
    await longDialog.waitFor({ state: 'hidden' })
    await long.route(longOrigin + '/**', route => new globalThis.URL(route.request().url()).pathname === sharePath
      ? route.fallback() : route.abort())
    await long.context().setOffline(true)
    await openLongShare()
    await decode(long, longQR, longURL)
    return { pixelDecode: 2, invitationMember: true, closeOnlyOrganizer: true, lazyFailureCopy: true,
      exactFragments: true, explicitRecovery: true, sourceRevoked: true, unrelatedSession: true, replacement: true,
      expiry: true, longOrigin: true, offlineRender: true, sourceStatus, sourceWrites: sourceWrites.length }
  } finally {
    await Promise.all(contexts.map((context) => context.close()))
  }
}
