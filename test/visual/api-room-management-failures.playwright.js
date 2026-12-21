// Lose profile and deletion receipts only after the local Worker commits.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders, roomFixture) => {
  const { base, check, role, api, newTab, createSession, openRoomDialog, hold, checkLockedSheet, close } = roomFixture(page, financeHeaders)

  const drop = async (tab, path, responses) => {
    await tab.route(base + path, async (route) => {
      const result = await route.fetch()
      responses.push(result.status())
      await route.abort()
    })
  }
  async function checkRosterRetry(tab, path) {
    const overview = path + '/expenses?include=active**'
    const fail = route => route.fulfill({ status: 503 })
    await tab.route(base + overview, fail)
    const people = await openRoomDialog(tab, 'Люди')
    const add = role(people, 'button', 'Додати людину')
    const retry = role(people, 'button', 'Оновити список')
    await retry.waitFor()
    check(await add.isDisabled(), 'A failed roster refresh blocks adding a person')
    await tab.unroute(base + overview, fail)

    const read = await hold(tab, overview, { method: 'GET' })
    try {
      await retry.click()
      check(await read.received === 200, 'The roster retry reads the current overview')
      check(await retry.isDisabled() && await add.isDisabled(), 'The held read locks retry and addition')
    } finally { read.release() }
    await retry.waitFor({ state: 'detached' })
    check(await add.isEnabled() && read.statuses.length === 1, 'One successful read restores the action')
    await tab.unroute(base + overview)
    await tab.keyboard.press('Escape')
    await people.waitFor({ state: 'hidden' })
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

  try {
    const owner = await newTab()
    const other = await newTab()
    await createSession(owner)
    await createSession(other)
    const creation = await api(owner, '/api/rooms', 'POST', { name: 'Кімната зі збоями', displayName: 'Іра' })
    check(creation.status() === 201, 'Seeded room through the real API')
    const { room } = await creation.json()
    const path = '/api/rooms/' + room.id
    await owner.goto(base + '/rooms/' + room.id)
    await role(owner, 'heading', room.name).waitFor()
    check((await api(other, path + '/participants', 'POST', { displayName: 'Сторонній' })).status() === 404, 'Outsider cannot add people')
    await checkRosterRetry(owner, path)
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

    // Keep the shared room intact while checking a lost deletion receipt in a second room.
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
    const endpoint = base + removedPath + '/delete'
    const confirm = role(remove, 'button', 'Видалити кімнату')
    const verify = role(remove, 'button', 'Перевірити стан')
    const methods = []
    other.on('request', request => {
      if (request.url() === endpoint) methods.push(request.method())
    })

    // A 404 leaves the outcome unknown. Only a verified available room permits reconfirmation.
    await other.route(endpoint, route => route.fulfill({ status: 404, json: { error: { code: 'room_not_found' } } }), { times: 1 })
    await confirm.click()
    await verify.waitFor()
    await other.route(endpoint, route => route.abort(), { times: 1 })
    await verify.click()
    await verify.click()
    await remove.getByText('Кімната ще доступна. Можеш підтвердити видалення ще раз.').waitFor()
    check(methods.join() === 'POST,GET,GET', 'A failed status check retries only the read')

    const lost = await hold(other, removedPath + '/delete', { loseResponse: true, method: 'POST' })
    try {
      await confirm.click()
      check(await lost.received === 200, 'The deletion actually committed on D1')
      await checkLockedSheet(other, remove)
      await confirm.evaluate(button => button.click())
    } finally { lost.release() }
    await other.route(endpoint, route => route.fulfill({ json: { state: 'pending' } }), { times: 1 })
    await verify.click()
    await remove.getByText('Кімната вже недоступна. Видалення даних триває.').waitFor()
    await other.waitForURL(base + '/')
    await verify.click()
    await remove.getByText('Дані кімнати повністю видалено.').waitFor()
    check(methods.join() === 'POST,GET,GET,POST,GET,GET', 'Only reconfirmation writes, even while purge is pending')
    check(lost.statuses.length === 1 && (await api(other, removedPath)).status() === 404,
      'A status check confirms the removal without another delete POST')
    await role(remove, 'button', 'Готово').click()
    // A committed purge with an unavailable final read returns 202. Only status needs retrying.
    const accepted = await newTab()
    await createSession(accepted)
    const created = await api(accepted, '/api/rooms', 'POST', { name: 'Перевірка', displayName: 'Оля' })
    const id = (await created.json()).room.id
    await accepted.goto(base + '/rooms/' + id)
    const sheet = await openRoomDialog(accepted, 'Видалити кімнату')
    const requests = []
    await accepted.route(base + '/api/rooms/' + id + '/delete', async route => {
      requests.push(route.request().method())
      const response = await route.fetch()
      if (route.request().method() === 'GET') return route.fulfill({ response })
      check(response.status() === 200, 'The local Worker purged the room')
      await route.fulfill({ status: 202, json: { purgePending: true } })
    })
    await role(sheet, 'button', 'Видалити кімнату').click()
    await sheet.getByText('Кімната вже недоступна. Видалення даних триває.').waitFor()
    await accepted.waitForURL(base + '/')
    await role(sheet, 'button', 'Перевірити стан').click()
    await sheet.getByText('Дані кімнати повністю видалено.').waitFor()
    check(requests.join() === 'POST,GET', 'Accepted deletion verifies gone without another write')
    check((await api(owner, path)).status() === 200, 'Neighbor remains available')
    return { cancelledDeletion: true, ambiguousDeletion: true, ambiguousParticipant: true }
  } finally {
    await close()
  }
}
