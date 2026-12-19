// Run on a disposable local Worker and D1.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = []
  function check(condition, reason) {
    if (condition) return
    const error = new Error(reason)
    Error.captureStackTrace(error, check)
    throw error
  }
  const role = (tab, kind, name) => tab.getByRole(kind, { name, exact: typeof name === 'string' })
  const request = async (tab, path, status, method = 'GET', data) => {
    const response = await tab.request.fetch(base + path, { method, headers: await financeHeaders(tab, base, path, method), data })
    check(response.status() === status, path + ' returned ' + response.status())
    return response.json()
  }
  const context = async () => {
    const instance = await browser.newContext({ viewport: { width: 390, height: 820 }, reducedMotion: 'reduce' })
    instance.setDefaultTimeout(15000)
    contexts.push(instance)
    return instance.newPage()
  }
  const focus = async (tab, locator) => locator.and(tab.locator(':focus')).waitFor()
  try {
    const [owner, member, device, outside] = await Promise.all([context(), context(), context(), context()])
    for (const tab of [owner, member, outside]) await request(tab, '/api/session', 201, 'POST')
    // Opening a sheet over Home must keep the same input and list observers mounted.
    let formerReads = 0
    const countFormer = request => {
      if (request.url() === base + '/api/rooms/former') formerReads++
    }
    outside.on('request', countFormer)
    const initialList = outside.waitForResponse(response => response.url() === base + '/api/rooms/former')
    await outside.goto(base)
    await initialList
    const codeField = role(outside, 'textbox', 'Є код кімнати?')
    await codeField.fill('ABCD')
    await role(outside, 'link', 'Створити кімнату').click()
    const create = role(outside, 'dialog', 'Створити кімнату')
    await create.waitFor()
    await outside.keyboard.press('Escape')
    await create.waitFor({ state: 'detached' })
    await outside.waitForURL(base + '/')
    await focus(outside, role(outside, 'heading', 'Спільні витрати з друзями'))
    check(await codeField.inputValue() === 'ABCD' && formerReads === 1,
      'Closing Create preserved the unfinished code and did not remount former rooms')
    outside.off('request', countFormer)

    const name = 'Вихідні в Карпатах'
    const { room, joinCode } = await request(owner, '/api/rooms', 201, 'POST', { name, displayName: 'Влад' })
    const joined = await request(member, '/api/invitations/join', 201, 'POST', { code: joinCode, displayName: 'Мая' })
    const path = '/api/rooms/' + room.id
    const url = base + '/rooms/' + room.id
    for (const displayName of ['Данило', 'Іра', 'Назар', 'Оля', 'Тарас']) {
      await request(owner, path + '/participants', 201, 'POST', { displayName })
    }
    const list = (await request(member, '/api/rooms', 200)).rooms
    check(list.length === 1 && list[0].participantCount === 7 && list[0].participantPreview.length === 3, 'List carries bounded roster with total')
    const { participants } = await request(member, path, 200)
    check(list[0].participantPreview.join() === participants.slice(0, 3).map(person => person.displayName).join(),
      'The three names match the room roster order')
    check((await request(outside, '/api/rooms', 200)).rooms.length === 0, 'Unrelated identity receives no roster preview')

    const listFailure = (route) => route.fulfill({ status: 503, json: { error: { code: 'room_operation_failed' } } })
    await owner.route(base + '/api/rooms', listFailure)
    await owner.goto(base)
    const retryRooms = role(owner, 'button', 'Спробувати ще раз')
    await retryRooms.waitFor()
    check(await role(owner, 'link', 'Створити кімнату').count() === 0, 'An unverified membership read does not reveal create')
    await role(owner, 'button', 'Приєднатися до кімнати').waitFor()
    await owner.unroute(base + '/api/rooms', listFailure)
    await retryRooms.click()
    const enterRoom = role(owner, 'link', 'Увійти до кімнати: ' + name)
    await enterRoom.waitFor()
    // A remounted session observer would turn a bad URL into a failed session check.
    let sessionReads = 0
    let detailReads = 0
    const rejectSession = route => {
      sessionReads++
      return listFailure(route)
    }
    const countDetails = request => {
      if (request.url() === base + path) detailReads++
    }
    owner.on('request', countDetails)
    await owner.route(base + '/api/session', rejectSession)
    const encoded = '/rooms/%' + room.id.charCodeAt(0).toString(16) + room.id.slice(1)
    async function seedRejectedEntry(rejected) {
      await owner.evaluate(path => {
        globalThis.history.pushState(null, '', path)
        globalThis.history.pushState(null, '', '/')
      }, rejected)
    }
    async function backToHome() {
      await owner.goBack()
      await owner.waitForURL(base + '/')
      const error = owner.locator('.notification').filter({ hasText: 'Сторінку не знайдено' })
      await error.waitFor()
      await role(owner, 'button', 'Закрити сповіщення').click()
      await error.waitFor({ state: 'detached' })
      check(sessionReads === 0, 'Rejected entry triggered a session read')
      check(detailReads === 0, 'Rejected entry triggered a room read')
    }
    for (const rejected of ['/join/', '/connect/', encoded, '/JOIN', '/rooms/not-an-id']) {
      await seedRejectedEntry(rejected)
      await backToHome()
      check(await enterRoom.isVisible(), 'Rejected entry hid the guest room')
    }

    async function checkDeletionTraversal(rejected, { holdWrite }) {
      const endpoint = base + path + '/delete'
      const methods = []
      const release = Promise.withResolvers()
      await owner.route(endpoint, async route => {
        const method = route.request().method()
        methods.push(method)
        if (method === 'GET') return route.continue()
        if (holdWrite) await release.promise
        await listFailure(route)
      })
      try {
        await seedRejectedEntry(rejected)
        const label = 'Видалити кімнату'
        await role(owner, 'button', label).click()
        const dialog = role(owner, 'dialog', label + '?')
        const confirm = role(dialog, 'button', label)
        const status = role(dialog, 'button', 'Перевірити стан')
        const sent = owner.waitForRequest(endpoint)
        await confirm.click()
        await sent
        if (!holdWrite) await status.waitFor()
        await backToHome()
        check(await dialog.isVisible(), 'Rejected entry discarded the deletion dialog')
        if (holdWrite) {
          await owner.keyboard.press('Escape')
          check(await confirm.isDisabled(), 'Pending deletion must remain locked after Back')
          await confirm.evaluate(button => button.click())
          release.resolve()
        }
        await status.waitFor()
        await status.click()
        await confirm.waitFor()
        check(methods.join() === 'POST,GET', 'Only the explicit status check may follow a failed deletion')
        await role(dialog, 'button', 'Скасувати').click()
        await dialog.waitFor({ state: 'detached' })
      } finally {
        release.resolve()
        await owner.unroute(endpoint)
      }
    }
    for (const rejected of ['/join/', '/rooms/not-an-id', '/JOIN']) {
      await checkDeletionTraversal(rejected, { holdWrite: true })
      await checkDeletionTraversal(rejected, { holdWrite: false })
    }
    await owner.unroute(base + '/api/session', rejectSession)
    owner.off('request', countDetails)

    const { guestId } = await request(owner, '/api/session', 200)
    const activity = []
    const observeActivity = request => {
      if (request.url() === base + '/api/session' && request.headers()['x-session-activity'] === 'explicit') {
        activity.push(request.headers()['x-expected-guest-id'])
      }
    }
    owner.on('request', observeActivity)
    const popup = owner.context().waitForEvent('page')
    await enterRoom.click({ modifiers: ['Control'] })
    const separate = await popup
    await separate.waitForURL(url)
    await separate.close()
    check(owner.url() === base + '/' && activity.length === 0, 'Modified click must leave the opener passive')
    await enterRoom.press('Enter')
    await owner.waitForURL(url)
    await role(owner, 'button', 'Видалити кімнату').waitFor()
    owner.off('request', observeActivity)
    check(activity.length === 1 && guestId && activity[0] === guestId, 'Keyboard navigation records one guest-bound activity read')

    activity.length = 0
    owner.on('request', observeActivity)
    const document = owner.waitForRequest(request => request.isNavigationRequest() && request.url() === base + '/')
    await owner.locator('.brand').click()
    await document
    await enterRoom.waitFor()
    owner.off('request', observeActivity)
    check(activity.length === 1, 'Brand navigation renews the document session once')

    await owner.goto(url)
    const deleteRoom = role(owner, 'button', 'Видалити кімнату')
    await deleteRoom.waitFor()
    const invite = role(owner, 'button', 'Запросити друзів')
    check(await invite.count() === 1, 'Only one invitation action')
    await owner.setViewportSize({ width: 1440, height: 900 })
    await role(owner, 'heading', 'Поки немає витрат').waitFor()
    await owner.screenshot({ path: 'room-organizer-1440.png' })
    const restBackground = await deleteRoom.evaluate(button => globalThis.getComputedStyle(button).backgroundColor)
    await deleteRoom.hover()
    const hover = await deleteRoom.evaluate(button => {
      const style = globalThis.getComputedStyle(button)
      return { background: style.backgroundColor, usesDangerColor: style.getPropertyValue('--action-hover') === style.getPropertyValue('--sg-danger-hover') }
    })
    check(hover.background !== restBackground && hover.usesDangerColor, 'Delete room uses the danger hover color')
    await owner.screenshot({ path: 'room-close-hover-1440.png' })
    await owner.mouse.move(0, 0)
    await owner.setViewportSize({ width: 390, height: 820 })
    await invite.press('Enter')
    const invitation = role(owner, 'dialog', 'Запросити друзів')
    await invitation.waitFor()
    await owner.keyboard.press('Escape')
    await invitation.waitFor({ state: 'hidden' })
    await focus(owner, invite)
    await owner.setViewportSize({ width: 1440, height: 900 })
    await invite.click()
    const inviteHeading = role(invitation, 'heading', 'Запросити друзів')
    await inviteHeading.click()
    check(await invitation.isVisible(), 'An inside click keeps the invitation open')
    const headingBounds = await inviteHeading.boundingBox()
    await owner.mouse.move(headingBounds.x + 5, headingBounds.y + 5)
    await owner.mouse.down()
    await owner.mouse.move(48, 48, { steps: 5 })
    await owner.mouse.up()
    check(await invitation.isVisible(), 'Dragging from the sheet onto the backdrop keeps it open')
    await owner.mouse.click(48, 48)
    await invitation.waitFor({ state: 'hidden' })
    await focus(owner, invite)
    await owner.setViewportSize({ width: 390, height: 820 })
    await role(owner, 'link', 'До моїх кімнат').press('Enter')
    await focus(owner, role(owner, 'heading', 'Мої кімнати'))
    check(await role(owner, 'link', 'Створити кімнату').count() === 0, 'An active owned room is opened from the membership card')
    await role(owner, 'img', /^7 людей:/).getByText('+4').waitFor({ state: 'attached' })
    await owner.screenshot({ path: 'my-rooms-390.png' })
    await role(owner, 'link', 'Увійти до кімнати: ' + name).press('Enter')
    await role(owner, 'heading', 'Поки немає витрат').waitFor()

    await member.goto(base)
    await role(member, 'link', 'Увійти до кімнати: ' + name).waitFor()
    await role(member, 'link', 'Створити кімнату').waitFor()
    await role(member, 'link', 'Увійти до кімнати: ' + name).click()
    await role(member, 'heading', 'Поки немає витрат').waitFor()
    check(await role(member, 'button', 'Видалити кімнату').count() === 0 &&
      await role(member, 'button', 'Запросити друзів').count() === 1, 'Joined member can share but cannot close the room')
    check((await request(member, path, 200)).room.participantId === joined.participantId, 'Returning and reopening preserves membership')
    await member.setViewportSize({ width: 320, height: 568 })
    check(await member.locator('html').evaluate(node => node.scrollWidth <= node.clientWidth + 1), 'Room fits a short narrow viewport')
    const addButton = role(member, 'button', 'Додати витрату')
    await addButton.press('Enter')
    const draft = role(member, 'dialog', 'Додати витрату')
    await role(draft, 'textbox', 'Назва витрати').fill('Зберегти чернетку')
    const expense = (await request(owner, path + '/expenses', 201, 'POST', {
      description: 'Локальна покупка', amount: 950, payerId: room.participantId, consumerIds: [joined.participantId],
    })).expense
    const refreshed = member.waitForResponse(response => response.url().startsWith(base + path + '/expenses?include=active') && response.ok())
    await member.evaluate(() => {
      const doc = globalThis.document
      Object.defineProperty(doc, 'visibilityState', { configurable: true, value: 'hidden' })
      doc.dispatchEvent(new globalThis.Event('visibilitychange', { bubbles: true }))
      Object.defineProperty(doc, 'visibilityState', { configurable: true, value: 'visible' })
      doc.dispatchEvent(new globalThis.Event('visibilitychange', { bubbles: true }))
      Reflect.deleteProperty(doc, 'visibilityState')
    })
    await refreshed
    check(await role(draft, 'textbox', 'Назва витрати').inputValue() === 'Зберегти чернетку', 'Tab return preserves unsaved input')
    await member.keyboard.press('Escape')
    await role(member, 'heading', expense.description).waitFor()

    await request(owner, path + '/settlements', 201, 'POST', {
      confirmed: true, selection: [{ expenseId: expense.id, expectedRevision: expense.revision }],
    })
    const offline = member.context()
    await offline.setOffline(true)
    await member.waitForFunction(() => !globalThis.navigator.onLine)
    await offline.setOffline(false)
    await role(member, 'heading', 'Фінальний підрахунок збережено').waitFor()
    await member.screenshot({ path: 'no-pending-320.png' })
    await deleteRoom.press('Enter')
    const deletion = role(owner, 'dialog', 'Видалити кімнату?')
    await role(deletion, 'button', 'Скасувати').press('Enter')
    await deletion.waitFor({ state: 'hidden' })
    await focus(owner, deleteRoom)
    const historyButton = role(owner, 'button', 'Вже пораховані · 1')
    await historyButton.press('Enter')
    await role(owner, 'dialog', 'Вже пораховані').waitFor()
    await owner.keyboard.press('Escape')
    await focus(owner, historyButton)
    await owner.keyboard.press('Tab')
    const balanceButton = role(owner, 'button', 'Мої розрахунки')
    await focus(owner, balanceButton)
    await owner.keyboard.press('Enter')
    const balances = role(owner, 'dialog', 'Мої розрахунки')
    await balances.getByText('Мая', { exact: true }).waitFor()
    await owner.keyboard.press('Escape')
    await balances.waitFor({ state: 'hidden' })
    await focus(owner, balanceButton)

    await member.reload()
    const peopleButton = role(member, 'button', /^Люди,/)
    await peopleButton.press('Enter')
    const people = role(member, 'dialog', 'Люди')
    const transfer = role(member, 'button', 'Доступ до профілю')
    await people.waitFor()
    await member.keyboard.press('Escape')
    await people.waitFor({ state: 'hidden' })
    await transfer.press('Enter')
    const manage = role(member, 'dialog', 'Доступ до профілю')
    await manage.waitFor()
    await member.keyboard.press('Escape')
    await focus(member, transfer)
    await member.setViewportSize({ width: 390, height: 820 })
    await peopleButton.press('Enter')
    await member.screenshot({ path: 'people-transfer-390.png' })
    await member.keyboard.press('Escape')
    await people.waitFor({ state: 'hidden' })
    await transfer.press('Enter')
    await role(manage, 'button', /^Перенести доступ/).press('Enter')
    const recovery = await role(member, 'dialog', 'Перенесення доступу').locator('code').textContent()
    await device.goto(recovery)
    const prompt = role(device, 'dialog', 'Відновити доступ')
    await focus(device, role(prompt, 'heading', 'Відновити доступ'))
    check(await role(device, 'link', 'Увійти до кімнати: ' + name).count() === 0, 'No room is exposed before redemption')
    await device.screenshot({ path: 'recovery-overlay-390.png' })
    await role(prompt, 'button', 'Скасувати').press('Enter')
    await device.waitForURL(base + '/')
    check(await role(device, 'link', 'Увійти до кімнати: ' + name).count() === 0, 'Anonymous cancellation leaves rooms private')
    const separateRoom = 'Моя окрема кімната'
    await request(outside, '/api/rooms', 201, 'POST', { name: separateRoom, displayName: 'Софія' })
    await outside.goto(recovery)
    await role(outside, 'dialog', 'Відновити доступ').waitFor()
    check(await outside.locator('#my-rooms').count() === 0, 'The recipient home remains private behind the dialog')
    await outside.keyboard.press('Escape')
    await role(outside, 'link', 'Увійти до кімнати: ' + separateRoom).waitFor()
    check(await role(outside, 'link', 'Увійти до кімнати: ' + name).count() === 0, 'Cancel preserves a signed-in recipient’s original memberships')
    await device.goto(recovery)
    await role(prompt, 'button', 'Підтвердити перенесення').press('Enter')
    await role(device, 'link', 'Увійти до кімнати: ' + name).waitFor()
    const oldSession = await member.request.get(base + '/api/session')
    check(oldSession.status() === 401, 'Recovery invalidates the earlier session')

    const checkDraft = async (tab, roomId, heading, pending) => {
      const roomUrl = base + '/rooms/' + roomId
      await tab.goto(roomUrl)
      await role(tab, 'heading', heading).waitFor()
      check(await role(tab, 'button', /^(Мої розрахунки|Вже пораховані)/).count() === 0,
        'No history or balances before settlement')
      check(await role(tab, 'button', 'Порахувати всі').isEnabled() === pending, 'Only a pending draft can be settled')
      const calculation = await request(tab, '/api/rooms/' + roomId + '/calculations', 200)
      check(!calculation.hasFinalized && calculation.pairs.length === 0 && calculation.pendingInvolvement === pending,
        'Unconfirmed expenses never create a balance')

      const reads = []
      const countLandingReads = request => {
        const path = new globalThis.URL(request.url()).pathname
        if (path === '/api/rooms/former' || path === '/api/rooms/allowance') reads.push(path)
      }
      tab.on('request', countLandingReads)
      const initial = ['former', 'allowance'].map(name => tab.waitForResponse(base + '/api/rooms/' + name))
      await tab.goto(roomUrl + '/settlements')
      await Promise.all(initial)
      const calculations = role(tab, 'dialog', 'Мої розрахунки')
      await role(calculations, 'heading', 'Ще немає підтверджених сум').waitFor()
      await tab.locator('main#main.room-landing').waitFor({ state: 'attached' })
      const guidance = pending ? 'Є витрати з твоєю участю, які ще не порахували.'
        : 'Розрахунки з’являться після підтвердження витрат організатором.'
      await calculations.getByText(guidance, { exact: true }).waitFor()
      check(await calculations.getByRole('checkbox').count() === 0, 'Unconfirmed expenses have no payment control')
      await tab.keyboard.press('Escape')
      await calculations.waitFor({ state: 'hidden' })
      await tab.waitForURL(base + '/')
      await focus(tab, role(tab, 'heading', 'Спільні витрати з друзями'))
      tab.off('request', countLandingReads)
      check(reads.length === 2, 'Closing settlements remounted landing observers')
    }
    const emptyOwner = await context()
    await request(emptyOwner, '/api/session', 201, 'POST')
    const empty = (await request(emptyOwner, '/api/rooms', 201, 'POST', { name: 'Порожня кімната', displayName: 'Влад' })).room
    await checkDraft(emptyOwner, empty.id, 'Поки немає витрат', false)
    const draftOwner = await context()
    await request(draftOwner, '/api/session', 201, 'POST')
    const onlyDeleted = (await request(draftOwner, '/api/rooms', 201, 'POST', { name: 'Видалена чернетка', displayName: 'Влад' })).room
    const expensesPath = '/api/rooms/' + onlyDeleted.id + '/expenses'
    const { expense: deletedDraft } = await request(draftOwner, expensesPath, 201, 'POST', {
      description: 'Чернетка', amount: 101, payerId: onlyDeleted.participantId, consumerIds: [onlyDeleted.participantId],
    })
    await checkDraft(draftOwner, onlyDeleted.id, 'Ще не пораховані', true)
    await request(draftOwner, expensesPath + '/' + deletedDraft.id, 200, 'DELETE', { expectedRevision: deletedDraft.revision })
    await checkDraft(draftOwner, onlyDeleted.id, 'Поки немає витрат', false)
    return { boundedRoster: true, unverifiedMembershipRetry: true, roomPermissions: true, deleteHover: true, returnFocus: true, draft: true, visibility: true,
      reconnect: true, cancelledDeletion: true, draftVisibility: true, emptyCalculationsGuidance: true, memberRecovery: true, privateBeforeConfirmation: true }
  } finally {
    await Promise.all(contexts.map(instance => instance.close()))
  }
}
