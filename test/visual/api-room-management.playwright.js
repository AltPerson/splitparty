// Run against a disposable migrated Worker and D1, in dev or built preview.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = []
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const role = (tab, kind, name) => tab.getByRole(kind, { name, exact: true })
  const get = (tab, path) => tab.request.get(base + path)
  const post = (tab, path, data) => tab.request.post(base + path, { headers: { Origin: base }, data })
  const context = async (width, storageState) => {
    const instance = await browser.newContext({ viewport: { width, height: 844 }, storageState, reducedMotion: 'reduce' })
    instance.setDefaultTimeout(12_000)
    contexts.push(instance)
    return instance
  }
  const openRoomDialog = async (tab, label) => {
    const opener = label === 'Люди' ? tab.getByRole('button', { name: /^Люди,/ }) : role(tab, 'button', label)
    await opener.press('Enter')
    const dialog = role(tab, 'dialog', label === 'Видалити кімнату' ? 'Видалити кімнату?' : label)
    await dialog.waitFor()
    return dialog
  }
  const join = async (tab, code) => {
    await tab.goto(base)
    await role(tab, 'textbox', 'Є код кімнати?').fill(code)
    await role(tab, 'button', 'Приєднатися до кімнати').press('Enter')
    await role(tab, 'heading', 'Приєднатися до кімнати').waitFor()
  }
  const recoveryPage = async (tab, url) => {
    try { return await tab.goto(url) }
    catch { throw new Error('Recovery document could not be opened') }
  }
  const roomName = 'Кімната для відновлення'
  try {
    const owner = await (await context(1440)).newPage()
    const member = await (await context(390)).newPage()
    const claimant = await (await context(320)).newPage()
    const device = await (await context(390)).newPage()
    await owner.goto(base)
    await role(owner, 'link', 'Створити кімнату').click()
    await role(owner, 'textbox', 'Назва кімнати').fill(roomName)
    await role(owner, 'textbox', 'Як тебе називати?').fill('Іра')
    await role(owner, 'button', 'Створити кімнату').press('Enter')
    await role(owner, 'heading', roomName).waitFor()
    const peopleTrigger = owner.getByRole('button', { name: /^Люди,/ })
    for (const width of [2560, 1440, 390]) {
      await owner.setViewportSize({ width, height: 844 })
      const roster = await openRoomDialog(owner, 'Люди')
      const bounds = await roster.boundingBox()
      check(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= width + 1 &&
        bounds.y + bounds.height <= 845, 'Live roster fits at ' + width + 'px')
      await owner.keyboard.press('Escape')
      await roster.waitFor({ state: 'hidden' })
      check(await peopleTrigger.evaluate((node) => node.ownerDocument.activeElement === node), 'Focus returns to roster trigger')
    }
    await owner.setViewportSize({ width: 1440, height: 844 })
    const roomPath = new globalThis.URL(owner.url()).pathname
    const roomApi = '/api' + roomPath
    const originalOwner = await (await get(owner, '/api/session')).json()
    const { joinCode } = await (await get(owner, roomApi + '/invitation')).json()

    await join(member, joinCode)
    const createProfile = role(member, 'radio', 'Створити свій профіль')
    if (await createProfile.count()) await createProfile.check()
    await role(member, 'textbox', 'Як тебе називати?').fill('Данило')
    await role(member, 'button', 'Приєднатися').press('Enter')
    await member.waitForURL((url) => url.pathname === roomPath)
    await role(member, 'heading', roomName).waitFor()
    const unrelatedGuest = await (await get(member, '/api/session')).json()
    const ownMemberRoom = await post(member, '/api/rooms', { name: 'Окрема кімната Данила', displayName: 'Данило' })
    check(ownMemberRoom.status() === 201, 'The other identity also has a private membership')
    const otherSession = await (await context(390, await member.context().storageState())).newPage()
    check(await role(member, 'button', 'Видалити кімнату').count() === 0, 'Regular member has no delete action')
    check(await role(member, 'button', 'Запросити друзів').count() === 1, 'Regular member can share the invitation')
    check((await role(member, 'button', 'Люди, 2 людини. Зайнято профілів: 2 з 15').innerText()).endsWith('2/15'), 'Roster action shows occupied profile slots')
    const addition = await openRoomDialog(member, 'Люди')
    await role(addition, 'button', 'Додати людину').click()
    await role(addition, 'textbox', 'Ім’я або нікнейм').fill('Софія')
    await role(addition, 'button', 'Додати').press('Enter')
    await addition.getByRole('status').filter({ hasText: 'Людину додано' }).waitFor()
    check(await role(addition, 'button', 'Додано').isDisabled(), 'Confirmed addition temporarily blocks the submit action')
    await role(addition, 'textbox', 'Ім’я або нікнейм').fill('СОФІЯ')
    await role(addition, 'button', 'Додати').waitFor()
    await role(addition, 'button', 'Додати').press('Enter')
    await addition.getByRole('alert').filter({ hasText: 'Таке ім’я вже є' }).waitFor()
    await member.keyboard.press('Escape')
    await addition.waitFor({ state: 'hidden' })
    const people = await openRoomDialog(member, 'Люди')
    check(await role(people, 'button', 'Додати людину').count() === 1, 'Add person is available from the roster')
    const freeProfile = people.locator('li').filter({ hasText: 'Софія' })
    await freeProfile.getByText('Вільний профіль').waitFor()
    await people.locator('li').filter({ hasText: 'Я' }).getByText('У кімнаті').waitFor()
    await member.screenshot({ path: '05b2-roster-390.png', animations: 'disabled' })
    await member.keyboard.press('Escape')

    await join(claimant, joinCode)
    await role(claimant, 'radio', 'Софія Вільний').check()
    await role(claimant, 'button', 'Приєднатися як Софія').press('Enter')
    await claimant.waitForURL((url) => url.pathname === roomPath)
    await role(claimant, 'heading', roomName).waitFor()
    const ownerRoster = await openRoomDialog(owner, 'Люди')
    await ownerRoster.locator('li').filter({ hasText: 'Софія' }).getByText('У кімнаті').waitFor()
    await owner.keyboard.press('Escape')

    const closure = await openRoomDialog(owner, 'Видалити кімнату')
    await role(closure, 'button', 'Скасувати').press('Enter')
    await closure.waitFor({ state: 'hidden' })
    check((await (await get(owner, roomApi)).json()).room.closedAt === null, 'Cancel leaves the room open')
    await claimant.reload()
    await role(claimant, 'heading', roomName).waitFor()

    await device.goto(base + '/recover')
    await device.getByRole('alert').filter({ hasText: 'Посилання неповне' }).waitFor()
    check(await role(device, 'button', 'Підтвердити перенесення').count() === 0, 'Recovery landing requires a complete link')
    await device.waitForURL(base + '/')
    await device.goto('about:blank')
    await device.goto(base + '/recover#bad')
    await device.getByRole('alert').filter({ hasText: 'Відкрий повне приватне посилання' }).waitFor()
    check(await role(device, 'button', 'Підтвердити перенесення').count() === 0, 'Malformed fragments cannot be redeemed')
    await device.waitForURL(base + '/')
    await device.goto('about:blank')
    await device.goto(base + '/recover#' + 'Z'.repeat(43))
    await device.getByRole('alert').filter({ hasText: 'Це посилання недійсне' }).waitFor()
    check(await role(device, 'button', 'Підтвердити перенесення').count() === 0, 'Unknown credentials never reach confirmation')
    check((await get(device, '/api/session')).status() === 401, 'An unknown token does not create a session')
    const modes = await openRoomDialog(owner, 'Доступ до профілю')
    const recovery = role(owner, 'dialog', 'Перенесення доступу')
    let issued = 0
    owner.on('request', (request) => {
      if (new globalThis.URL(request.url()).pathname === '/api/profile-access' && request.method() === 'POST') issued++
    })
    check(await modes.locator('code').count() === 0 && issued === 0, 'Opening the dialog does not issue a credential')
    await role(modes, 'button', /^Перенести доступ/).press('Enter')
    const url = await recovery.locator('code').textContent()
    check(issued === 1 && await role(recovery, 'button', 'Оновити посилання').isDisabled(), 'The first issuance starts the cooldown')
    await owner.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
    await role(recovery, 'button', 'Скопіювати посилання').press('Enter')
    await recovery.getByRole('status').filter({ hasText: 'Посилання скопійовано' }).waitFor()
    check(await owner.evaluate(() => globalThis.navigator.clipboard.readText()) === url, 'Copy uses the returned credential')
    await owner.evaluate(() => globalThis.navigator.clipboard.writeText(''))
    await owner.keyboard.press('Escape')
    const reopened = await openRoomDialog(owner, 'Доступ до профілю')
    check(await reopened.locator('code').count() === 0, 'Reopening never shows the old raw link')
    await owner.keyboard.press('Escape')

    let redemptions = 0
    let sessionWrites = 0
    member.on('request', (request) => {
      const path = new globalThis.URL(request.url()).pathname
      if (request.method() === 'POST') {
        if (path === '/api/profile-access/redeem') redemptions++
        if (path === '/api/session') sessionWrites++
      }
    })
    const document = await recoveryPage(member, url)
    await role(member, 'heading', 'Відновити доступ').waitFor()
    check(redemptions === 0 && sessionWrites === 0, 'Navigation does not redeem or create a guest session')
    check(document.headers()['cache-control']?.includes('no-store'), 'Recovery document uses no-store')
    check(document.headers()['referrer-policy'] === 'no-referrer', 'Recovery document sends no-referrer')
    const csp = document.headers()['content-security-policy']
    if (csp) check(csp.includes("script-src 'self'") && csp.includes("frame-ancestors 'none'"), 'Built recovery CSP restricts scripts and embedding')
    check(await member.locator('html').evaluate((node) => node.scrollWidth <= node.clientWidth + 1), 'Recovery page fits a narrow viewport')
    await member.screenshot({ path: '05b2-recovery-confirmation-390.png', animations: 'disabled' })
    await role(member, 'button', 'Підтвердити перенесення').press('Enter')
    await role(member, 'link', 'Увійти до кімнати: ' + roomName).waitFor()
    check(await role(member, 'link', 'Увійти до кімнати: Окрема кімната Данила').count() === 0, 'Recovered memberships exclude the replaced browser identity')
    check(new globalThis.URL(member.url()).hash === '' && redemptions === 1 && sessionWrites === 0, 'Recovery replaces the token URL and never creates a prerequisite session')
    check((await (await get(member, '/api/session')).json()).guestId === originalOwner.guestId, 'Recovered cookie identifies the organizer')
    check((await (await get(otherSession, '/api/session')).json()).guestId === unrelatedGuest.guestId, 'The prior unrelated guest still has a valid identity')
    check((await (await get(otherSession, '/api/rooms')).json()).rooms.some(({ name }) => name === 'Окрема кімната Данила'),
      'The unrelated guest retains access to its own private room')
    await role(member, 'link', 'Увійти до кімнати: ' + roomName).click()
    const recoveredRoster = await openRoomDialog(member, 'Люди')
    await recoveredRoster.locator('.roster-self').getByText('Організатор', { exact: true }).waitFor()
    await member.keyboard.press('Escape')
    await recoveredRoster.waitFor({ state: 'hidden' })
    check((await get(owner, roomApi)).status() === 401, 'The old organizer session cannot read the room')
    await owner.reload()
    await owner.getByRole('alert').filter({ hasText: 'Сесія більше не діє' }).waitFor()
    check(await role(owner, 'heading', roomName).count() === 0, 'The old organizer browser no longer renders private room data')
    const used = new globalThis.URL(url)
    check((await post(device, '/api/recovery/redeem', { token: used.hash.slice(1) })).status() === 400, 'The used link cannot be redeemed again')

    const nextRecovery = await openRoomDialog(member, 'Доступ до профілю')
    await role(nextRecovery, 'button', /^Перенести доступ/).click()
    const nextTransfer = role(member, 'dialog', 'Перенесення доступу')
    await role(nextTransfer, 'button', 'Оновити посилання').click({ timeout: 65_000 })
    const deviceLink = await nextTransfer.locator('code').textContent()
    check((await get(device, '/api/session')).status() === 401, 'Independent device starts without a session')
    let deviceSessionWrites = 0
    device.on('request', (request) => {
      if (request.method() === 'POST' && new globalThis.URL(request.url()).pathname === '/api/session') deviceSessionWrites++
    })
    await recoveryPage(device, deviceLink)
    await role(device, 'button', 'Підтвердити перенесення').press('Enter')
    await role(device, 'link', 'Увійти до кімнати: ' + roomName).waitFor()
    check(deviceSessionWrites === 0, 'Recovery works from a signed-out browser without creating a guest')
    check((await (await get(device, '/api/session')).json()).guestId === originalOwner.guestId, 'The new device restores the organizer identity')
    await role(device, 'link', 'Увійти до кімнати: ' + roomName).click()
    const remove = await openRoomDialog(device, 'Видалити кімнату')
    await role(remove, 'button', 'Видалити кімнату').press('Enter')
    await remove.getByText('Дані кімнати повністю видалено.').waitFor()
    await role(remove, 'button', 'Готово').click()
    check((await get(claimant, roomApi)).status() === 404, 'A deleted room is no longer readable by previous members')
    return { roomManagement: true, recovery: true, liveRoster: [390, 1440, 2560], independentContexts: contexts.length, viewports: [320, 390, 1440], builtCsp: Boolean(csp) }
  } finally {
    await Promise.all(contexts.map((instance) => instance.close()))
  }
}
