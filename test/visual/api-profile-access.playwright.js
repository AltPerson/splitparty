// Use an artifact directory with node_modules linked to the repository's dependencies.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = []
  const check = (value, message) => { if (!value) throw new Error(message) }
  const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true })
  const button = (scope, name) => role(scope, 'button', name)
  async function tab(width) {
    const context = await browser.newContext({ viewport: { width, height: 850 }, bypassCSP: true, reducedMotion: 'reduce' })
    context.setDefaultTimeout(12_000)
    contexts.push(context)
    return context.newPage()
  }
  const api = (target, path, method = 'GET', data, guest) =>
    target.request.fetch(base + path, { method, data, headers: { Origin: base, ...(guest && { 'X-Expected-Guest-Id': guest }) } })
  async function json(target, path, expected, method, data, guest) {
    const response = await api(target, path, method, data, guest)
    check(response.status() === expected, path + ': ' + response.status())
    return response.json()
  }
  async function access(target) {
    await button(target, 'Доступ до профілю').click()
    const dialog = role(target, 'dialog', 'Доступ до профілю')
    await dialog.waitFor()
    check(await target.locator('dialog[open]').count() === 1, 'Profile access opens directly from the header')
    return dialog
  }
  async function cancelBeforeConfirmation(tab, label) {
    await tab.emulateMedia({ reducedMotion: 'no-preference' })
    const confirm = button(tab, label)
    await confirm.focus()
    await confirm.evaluate(node => {
      node.addEventListener('keydown', event => {
        if (event.key === 'Enter') globalThis.sessionStorage.setItem('enterDuringExit', 'yes')
      })
    })

    // Native cancellation navigates home. Keep the old document alive through Enter.
    const release = Promise.withResolvers()
    await tab.route(base + '/', async route => {
      await release.promise
      await route.continue()
    }, { times: 1 })
    try {
      const leaving = tab.waitForRequest(base + '/')
      await tab.keyboard.press('Escape')
      await leaving
      await tab.keyboard.press('Enter')
    } finally {
      release.resolve()
    }
    await tab.waitForURL(base + '/')
    const entered = await tab.evaluate(() => globalThis.sessionStorage.getItem('enterDuringExit'))
    if (entered !== 'yes') throw new Error('Enter missed the original confirmation during dismissal')
  }
  const options = '/api/profile-access'
  const redemption = options + '/redeem'
  const statusPath = options + '/status'
  const session = '/api/session'
  try {
    const [source, receiver, third, spare, changed] = await Promise.all([tab(1440), tab(320), tab(390), tab(768), tab(390)])
    const owner = (await json(source, session, 201, 'POST')).guestId
    const thirdGuest = (await json(third, session, 201, 'POST')).guestId
    await json(changed, session, 201, 'POST')
    const { room } = await json(source, '/api/rooms', 201, 'POST', { name: 'Спільний профіль', displayName: 'Мая' }, owner)
    const roomUrl = base + '/rooms/' + room.id
    await source.goto(roomUrl)
    const group = role(source, 'group', 'Учасники кімнати')
    await source.getByText('Поки немає витрат', { exact: true }).waitFor()
    const empty = source.locator('.expense-section .empty')
    check(await empty.locator('img').isVisible(), 'The empty room keeps its illustration')
    const people = button(source, 'Люди, 1 людина. Зайнято профілів: 1 з 15')
    check((await people.innerText()).trim().endsWith('1/15'), 'Roster button shows the occupied profile slots beside its icons')
    for (const width of [320, 390, 1440]) {
      await source.setViewportSize({ width, height: 850 })
      const [inviteBox, peopleBox, emptyBox] = await Promise.all([
        button(group, 'Запросити друзів').boundingBox(), people.boundingBox(), empty.boundingBox(),
      ])
      check(inviteBox && peopleBox && emptyBox && inviteBox.y === peopleBox.y && inviteBox.x > peopleBox.x && peopleBox.y + peopleBox.height < emptyBox.y,
        `Room actions share a row above the empty state at ${width}px`)
      check(await source.locator('html').evaluate((node) => node.scrollWidth <= node.clientWidth + 1), `Room fits ${width}px`)
      if (width === 390) await source.screenshot({ path: 'room-membership-actions-390.png', clip: { x: 0, y: 0, width: 390, height: 435 } })
    }
    await source.screenshot({ path: 'room-membership-actions-1440.png', clip: { x: 300, y: 0, width: 840, height: 480 } })
    await people.click()
    const roster = role(source, 'dialog', 'Люди')
    await roster.waitFor()
    await button(roster, 'Закрити вікно').click()
    check(await people.evaluate((node) => node === node.ownerDocument.activeElement), 'Closing the roster restores focus to the count')
    await source.evaluate(() => Object.defineProperty(globalThis.document, 'visibilityState', { configurable: true, value: 'visible' }))
    const sheet = await access(source)
    await sheet.getByText('Користуйся профілем на кількох пристроях одночасно.').waitFor()
    await sheet.screenshot({ path: 'profile-access-options-1440.png' })

    let posted = 0
    let issued = 0
    let sessionPolls = 0
    let linkPolls = 0
    source.on('request', (request) => {
      const path = new globalThis.URL(request.url()).pathname
      if (path === options && request.method() === 'POST') issued++
      if (path === '/api/session/status') sessionPolls++
      if (path === statusPath) linkPolls++
    })
    receiver.on('request', (request) => { if (new globalThis.URL(request.url()).pathname === redemption) posted++ })
    await button(sheet, /^Підключити пристрій/).click()
    const connectSheet = role(source, 'dialog', 'Підключення пристрою')
    const link = await connectSheet.locator('code').textContent()
    const qr = role(connectSheet, 'img', 'QR-код підключення пристрою')
    check(await sheet.count() === 0 && await connectSheet.locator('code').isVisible(), 'QR view shows the address without access options')
    check(await source.locator('dialog[open]').count() === 1, 'The QR dialog replaces the mode chooser')
    check(await button(connectSheet, 'Оновити посилання').isDisabled(), 'Regeneration is locked for the current minute')
    await connectSheet.getByText('Посилання дійсне 1 хвилину.').waitFor()
    await button(connectSheet, 'До способів доступу').click()
    check(!await sheet.getByText(/\d:\d\d/).count(), 'Mode selection has no countdown')
    await button(sheet, /^Перенести доступ/).click()
    const transferSheet = role(source, 'dialog', 'Перенесення доступу')
    const independent = await transferSheet.locator('code').textContent()
    check(independent !== link && new globalThis.URL(independent).pathname === '/recover' &&
      await button(transferSheet, 'Оновити посилання').isDisabled(), 'Transfer has its own URL and timer')
    await button(transferSheet, 'До способів доступу').click()
    await button(sheet, /^Підключити пристрій/).click()
    check(await connectSheet.locator('code').textContent() === link && issued === 2, 'Returning to the mode reuses its link')
    const image = (await qr.screenshot()).toString('base64')
    await source.addScriptTag({ path: 'node_modules/jsqr/dist/jsQR.js' })
    const decoded = await source.evaluate(async (png) => {
      const image = new globalThis.Image()
      image.src = 'data:image/png;base64,' + png
      await image.decode()
      const canvas = globalThis.document.createElement('canvas')
      canvas.width = image.width
      canvas.height = image.height
      const context = canvas.getContext('2d')
      context.drawImage(image, 0, 0)
      return globalThis.jsQR(context.getImageData(0, 0, image.width, image.height).data, image.width, image.height)?.data
    }, image)
    check(decoded === link && new globalThis.URL(link).pathname === '/connect', 'QR decodes to the exact fragment-bearing connect URL')
    await connectSheet.screenshot({ path: 'profile-access-issued-1440.png', mask: [qr, connectSheet.locator('.invite-preview')], maskColor: '#e9ebef' })
    await source.setViewportSize({ width: 390, height: 780 })
    check(await connectSheet.evaluate((node) => node.scrollWidth <= node.clientWidth + 1), 'The QR view fits a mobile viewport')
    for (const width of [320, 390, 440]) {
      await source.setViewportSize({ width, height: 780 })
      const [addressBox, copyBox, renewBox] = await Promise.all([
        connectSheet.locator('code').boundingBox(), button(connectSheet, 'Скопіювати посилання').boundingBox(),
        button(connectSheet, 'Оновити посилання').boundingBox(),
      ])
      check(addressBox.y < copyBox.y && copyBox.y + copyBox.height < renewBox.y &&
        copyBox.x === renewBox.x && copyBox.width === renewBox.width,
      'The full address appears above stacked full-width actions at ' + width)
    }
    await source.setViewportSize({ width: 390, height: 780 })
    await connectSheet.screenshot({ path: 'profile-access-issued-390.png', mask: [qr, connectSheet.locator('.invite-preview')], maskColor: '#e9ebef' })
    await source.setViewportSize({ width: 1440, height: 850 })
    const desktopCopy = await button(connectSheet, 'Скопіювати посилання').boundingBox()
    const desktopRenew = await button(connectSheet, 'Оновити посилання').boundingBox()
    check(desktopCopy.y === desktopRenew.y && desktopCopy.x < desktopRenew.x, 'Desktop keeps both actions in a row')
    await source.evaluate(() => Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true, value: { writeText: () => Promise.reject(new Error('Clipboard unavailable in this test')) },
    }))
    await button(connectSheet, 'Скопіювати посилання').click()
    await connectSheet.getByRole('status').filter({ hasText: 'скопіюй вручну' }).waitFor()
    check(await connectSheet.locator('code').isVisible(), 'Manual copy remains available if the clipboard fails')

    await receiver.goto(link)
    const confirmation = role(receiver, 'dialog', 'Підключити пристрій')
    await confirmation.waitFor()
    check(posted === 0, 'Preview makes no redemption')
    check(await confirmation.evaluate((node) => node.scrollWidth <= node.clientWidth), 'Narrow confirmation fits')
    await confirmation.screenshot({ path: 'profile-access-confirmation-320.png' })
    await cancelBeforeConfirmation(receiver, 'Підтвердити підключення')
    if (posted !== 0) throw new Error('Dismissed confirmation attempted to connect')
    check((await api(receiver, session)).status() === 401, 'Cancel leaves the receiver anonymous')

    const previewPath = base + options + '/preview'
    let legacyFallbacks = 0
    receiver.on('request', (request) => { if (request.url() === base + '/api/recovery/redeem') legacyFallbacks++ })
    await receiver.route(previewPath, (route) => route.fulfill({ status: 404, json: { error: 'Not found' } }))
    await receiver.goto(link)
    await receiver.getByRole('alert').filter({ hasText: 'Сервіс поки недоступний.' }).waitFor()
    check(!await button(receiver, 'Підтвердити підключення').count() && legacyFallbacks === 0 && posted === 0,
      'An unsupported Worker endpoint never offers confirmation or tries the legacy redemption')
    await receiver.waitForURL(base + '/')
    await receiver.unroute(previewPath)

    // Change the live cookie after confirmation was rendered, without changing the HTML.
    await changed.goto(link)
    const changedConfirm = button(changed, 'Підтвердити підключення')
    await changedConfirm.waitFor()
    await changed.context().addCookies(await third.context().cookies(base))
    await changedConfirm.click()
    await changed.getByRole('alert').filter({ hasText: 'Активна сесія в цьому браузері змінилася. Переглянь умови ще раз.' }).waitFor()
    check(!(await changedConfirm.count()), 'Stale cookie requires a new preview')
    await button(changed, 'Спробувати ще раз').click()
    await changedConfirm.waitFor()
    await changed.keyboard.press('Escape')
    await changed.waitForURL(base + '/')

    await receiver.goto(link)
    await button(receiver, 'Підтвердити підключення').press('Enter')
    await role(receiver, 'link', 'Увійти до кімнати: Спільний профіль').waitFor()
    await receiver.getByRole('status').filter({ hasText: 'Пристрій підключено' }).waitFor()
    check(receiver.url() === base + '/' && posted === 1, 'Verified receiver success clears the URL and never replays')
    await connectSheet.getByRole('status').filter({ hasText: 'Новий пристрій підключено.' }).waitFor()
    await qr.waitFor({ state: 'hidden' })
    await source.keyboard.press('Escape')
    await connectSheet.waitFor({ state: 'hidden' })
    check(await source.locator('dialog[open]').count() === 0, 'Closing profile access returns to the room')
    await access(source)
    await sheet.getByText('2/2 сесії').waitFor()
    await sheet.screenshot({ path: 'profile-access-limit-1440.png' })
    check(await button(sheet, /^Підключити пристрій/).isDisabled(), 'A third session is blocked in the UI')
    check(await button(sheet, /^Перенести доступ/).isEnabled() && await sheet.locator('code').count() === 0 &&
      !await sheet.getByText(/\d:\d\d/).count() && source.url() === roomUrl, 'Reopening offers modes without a countdown or the old QR')
    check(linkPolls > 0, 'Connect uses the credential status poll')
    const sourceCookie = (await source.context().cookies(base))[0].value
    const receiverCookie = (await receiver.context().cookies(base))[0].value
    check(sourceCookie !== receiverCookie, 'Both browsers hold distinct cookies')
    check((await json(source, session, 200)).guestId === owner && (await json(receiver, session, 200)).guestId === owner,
      'The devices access a single profile')

    await button(sheet, /^Перенести доступ/).click()
    await button(transferSheet, 'Оновити посилання').click({ timeout: 65_000 })
    const transfer = await transferSheet.locator('code').textContent()
    let transferWrites = 0
    spare.on('request', request => { if (request.url() === base + redemption) transferWrites++ })
    await spare.goto(transfer)
    await cancelBeforeConfirmation(spare, 'Підтвердити перенесення')
    check(transferWrites === 0, 'Dismissal never transfers access')
    await spare.goto(transfer)
    await button(spare, 'Підтвердити перенесення').click()
    await role(spare, 'link', 'Увійти до кімнати: Спільний профіль').waitFor()
    await spare.getByRole('status').filter({ hasText: 'Доступ відновлено' }).waitFor()
    check(transferWrites === 1, 'Reopened transfer writes exactly once')
    await source.waitForURL(base + '/')
    await source.getByRole('alert').filter({ hasText: 'Доступ на цьому пристрої завершено.' }).waitFor()
    check(sessionPolls > 0 && (await api(receiver, session)).status() === 401, 'Transfer at the cap ends both old sessions')
    check((await json(third, session, 200)).guestId === thirdGuest, 'Unrelated guest is still live')
    return { exactQr: true, cancel: true, receiverPrecondition: true, connect: true, atCapacity: true, transfer: true, linkPolls, sessionPolls }
  } finally {
    await Promise.all(contexts.map((context) => context.close()))
  }
}
