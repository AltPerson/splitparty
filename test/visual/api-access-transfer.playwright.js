// Transfer to an existing identity and then a signed-out device, using the real cooldown.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders, roomFixture) => {
  const { base, check, role, newTab, createSession, openRoomDialog, contextCount, close } = roomFixture(page, financeHeaders)
  const get = (tab, path) => tab.request.get(base + path)
  const post = (tab, path, data) => tab.request.post(base + path, { headers: { Origin: base }, data })
  const recoveryPage = async (tab, url) => {
    try { return await tab.goto(url) }
    catch { throw new Error('Recovery document could not be opened') }
  }
  const roomName = 'Кімната для відновлення'
  try {
    const owner = await newTab({ width: 1440, height: 844 })
    const member = await newTab({ width: 390, height: 844 })
    const claimant = await newTab({ width: 320, height: 844 })
    const device = await newTab({ width: 390, height: 844 })
    await createSession(owner)
    await createSession(member)
    await createSession(claimant)

    // Keep the shared room, claimed profile and separate private room across the identity change.
    const created = await post(owner, '/api/rooms', { name: roomName, displayName: 'Іра' })
    check(created.status() === 201, 'Created the shared room')
    const { room, joinCode } = await created.json()
    const roomApi = '/api/rooms/' + room.id
    const joinPath = '/api/invitations/join'
    check((await post(member, joinPath, { code: joinCode, displayName: 'Данило' })).status() === 201, 'Recipient joined the shared room')
    const profile = await post(member, roomApi + '/participants', { displayName: 'Софія' })
    check(profile.status() === 201, 'Created a profile to claim')
    const participantId = (await profile.json()).id
    const claim = await post(claimant, joinPath, { code: joinCode, participantId })
    check(claim.status() === 200 && (await claim.json()).participantId === participantId, 'Independent device claimed the profile')
    await owner.goto(base + '/rooms/' + room.id)
    await role(owner, 'heading', roomName).waitFor()
    const originalOwner = await (await get(owner, '/api/session')).json()
    const unrelatedGuest = await (await get(member, '/api/session')).json()
    const ownMemberRoom = await post(member, '/api/rooms', { name: 'Окрема кімната Данила', displayName: 'Данило' })
    check(ownMemberRoom.status() === 201, 'The other identity also has a private membership')
    const otherSession = await newTab({ width: 390, height: 844, storageState: await member.context().storageState() })
    await member.goto(base + '/rooms/' + room.id)
    await role(member, 'heading', roomName).waitFor()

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
    return { recovery: true, independentContexts: contextCount(), builtCsp: Boolean(csp) }
  } finally {
    await close()
  }
}
