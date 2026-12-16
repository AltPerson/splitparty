// Run against a real disposable Worker/D1. Route failures occur after real writes.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const contexts = []
  const check = (value, message) => { if (!value) throw new Error(message) }
  const role = (tab, kind, name) => tab.getByRole(kind, { name, exact: true })
  const button = (tab, name) => role(tab, 'button', name)
  const field = (tab, name) => role(tab, 'textbox', name)
  const dialog = (tab, name) => role(tab, 'dialog', name)
  const api = async (tab, path, method = 'GET', data, headers = {}) => {
    if (method === 'POST' && path.endsWith('/expenses')) {
      const { guestId } = await (await tab.request.get(base + '/api/session')).json()
      const { room } = await (await tab.request.get(base + path.slice(0,-9))).json()
      headers = { 'X-SplitParty-Finance': 'expense-create-v5', 'Idempotency-Key': globalThis.crypto.randomUUID(),
        'X-Expected-Guest-Id': guestId, 'X-Membership-Version': String(room.membershipVersion),
        'X-Roster-Version': String(room.rosterVersion), ...headers }
    }
    return tab.request.fetch(base + path, { method, data, headers: { 'X-SplitParty-Finance': 'expense-allocation-v4', Origin: base, ...headers } })
  }
  const json = async (tab, path, expected, method, data) => {
    const response = await api(tab, path, method, data)
    check(response.status() === expected, method + ' ' + path + ' returned ' + response.status())
    return response.json()
  }
  const tab = async (width) => {
    const context = await page.context().browser().newContext({ viewport: { width, height: 800 }, reducedMotion: 'reduce' })
    contexts.push(context)
    context.setDefaultTimeout(10_000)
    return context.newPage()
  }
  const fill = async (editor, description, amount) => {
    await field(editor, 'Назва витрати').fill(description)
    await field(editor, 'Сума').fill(amount)
  }
  const close = async (tab, modal) => {
    await modal.locator('button[aria-label="Закрити вікно"]:enabled').first().waitFor()
    await tab.keyboard.press('Escape')
    await modal.waitFor({ state: 'hidden' })
  }
  const drop = async (tab, path, method) => {
    const received = Promise.withResolvers()
    const release = Promise.withResolvers()
    const statuses = []
    const handler = async (route) => {
      if (route.request().method() !== method) return route.fallback()
      const result = await route.fetch()
      statuses.push(result.status())
      received.resolve(result.status())
      await release.promise
      await route.abort()
    }
    await tab.route(base + path, handler)
    return { statuses, received: received.promise, release: release.resolve, remove: () => tab.unroute(base + path, handler) }
  }
  const refresh = async (tab, list, step) => {
    const response = tab.waitForResponse((response) => (response.url() === base + list || response.url().startsWith(base + list + '&since=')) && response.request().method() === 'GET')
    try {
      if (step === 'restored read') await button(tab, 'Спробувати ще раз').click()
      else await tab.evaluate(() => {
        globalThis.dispatchEvent(new globalThis.Event('offline'))
        globalThis.dispatchEvent(new globalThis.Event('online'))
      })
      return await response
    } catch (cause) { throw new Error('Expense refresh failed at ' + step, { cause }) }
  }
  const blocked = async (tab, dialog) => {
    await tab.keyboard.press('Escape')
    check(await dialog.isVisible() && await button(dialog, 'Закрити вікно').isDisabled(), 'Pending write locks dismissal')
  }
  const review = (editor) => role(editor, 'region', 'Перевірка витрати')
  try {
    const a = await tab(390)
    const b = await tab(1440)
    const foreign = await tab(390)
    const owner = (await json(a, '/api/session', 201, 'POST')).guestId
    await json(b, '/api/session', 201, 'POST')
    await json(foreign, '/api/session', 201, 'POST')
    const created = await json(a, '/api/rooms', 201, 'POST', { name: 'Перевірка мережевих збоїв', displayName: 'Іра' })
    const { room, joinCode } = created
    const path = '/api/rooms/' + room.id
    const list = path + '/expenses'
    const active = list + '?include=active'
    const { participantId } = await json(b, '/api/invitations/join', 201, 'POST', { code: joinCode, displayName: 'Данило' })
    const browserPath = base + '/rooms/' + room.id
    const title = 'Повторювана покупка'
    const fields = { description: title, amount: 1001, payerId: room.participantId, consumerIds: [room.participantId, participantId] }
    const original = (await json(b, list, 201, 'POST', fields)).expense
    await a.routeWebSocket('**/live', () => {})
    await a.goto(browserPath)
    await b.goto(browserPath)
    await role(a, 'heading', title).waitFor()

    let unavailableReads = 0
    const unavailable = async (route) => {
      unavailableReads++
      await route.fulfill({ status: 503, json: { error: { code: 'expense_operation_failed' } } })
    }
    await a.route(base + active + '*', unavailable)
    await refresh(a, active, 'failing read')
    await role(a, 'heading', 'Не вдалося завантажити витрати').waitFor()
    check(unavailableReads > 0 && await role(a, 'heading', 'Поки немає витрат').count() === 0, 'Failed reads are distinct from a successful empty room')
    const failedPanel = await a.locator('.expense-section > .empty').boundingBox()
    const retryBounds = await button(a, 'Спробувати ще раз').boundingBox()
    check(Math.abs(failedPanel.x + failedPanel.width / 2 - retryBounds.x - retryBounds.width / 2) <= 1, 'Failed-read retry is centered in its panel')
    await a.screenshot({ path: 'expense-read-error.png' })
    await a.unroute(base + active + '*', unavailable)
    await refresh(a, active, 'restored read')
    await role(a, 'heading', title).waitFor()

    await button(a, 'Додати витрату').press('Enter')
    let editor = dialog(a, 'Додати витрату')
    await fill(editor, title, '10,01')
    const lostCreate = await drop(a, list, 'POST')
    try {
      await button(editor, 'Зберегти витрату').press('Enter')
      check(await lostCreate.received === 201, 'Worker committed ambiguous creation')
      await blocked(a, editor)
    } finally { lostCreate.release() }
    await button(review(editor), 'Повторити збереження').waitFor()
    check(await button(editor, 'Зберегти витрату').count() === 0, 'No fresh save while recovering')
    check(lostCreate.statuses.length === 1, 'Creation was not replayed')
    await a.screenshot({ path: '05b3-expense-uncertain-390.png', animations: 'disabled' })
    await lostCreate.remove()
    await close(a, editor)
    await a.reload()
    await role(a, 'heading', title).first().waitFor()
    await button(a, 'Додати витрату').press('Enter')
    editor = dialog(a, 'Додати витрату')
    await button(review(editor), 'Повторити збереження').press('Enter')
    await editor.waitFor({state:'hidden'})
    check((await json(a,list,200)).expenses.length === 2, 'Only the two independent purchases exist')
    await button(a, 'Додати витрату').click()
    editor = dialog(a, 'Додати витрату')
    await fill(editor, 'Чернетка після збою', '14,11')
    await button(editor, 'Додати до витрати').press('Enter')
    const picker = dialog(a, 'Хто ділить витрату?')
    await button(picker, 'Додати нову людину').press('Enter')
    const profile = dialog(a, 'Як звати цю людину?')
    await field(profile, 'Ім’я або нікнейм').fill('Оля')
    const added = await drop(a, path + '/participants', 'POST')
    try {
      await button(profile, 'Додати').press('Enter')
      check(await added.received === 201, 'Worker committed profile creation')
      await blocked(a, profile)
    } finally { added.release() }
    await profile.getByRole('alert').filter({ hasText: 'Хто його додав, підтвердити не вдалося' }).waitFor()
    await added.remove()
    await close(a, profile)
    check(!await role(picker, 'checkbox', 'Оля').isChecked(), 'Uncertain profile is never auto-selected')
    await button(picker, 'Додати нову людину').press('Enter')
    await json(b, path + '/participants', 201, 'POST', { displayName: 'Мая' })
    await field(profile, 'Ім’я або нікнейм').fill('МАЯ')
    await button(profile, 'Додати').press('Enter')
    await profile.getByRole('alert').filter({ hasText: 'Таке ім’я вже є' }).waitFor()
    await close(a, profile)
    check(!await role(picker, 'checkbox', 'Мая').isChecked(), 'Concurrent duplicate profile is not selected')
    await button(picker, 'Готово').press('Enter')
    await picker.waitFor({ state: 'hidden' })
    check(await field(editor, 'Сума').inputValue() === '14,11', 'Participant failures preserve expense draft')
    await close(a, editor)

    const duplicated = (await json(a, list, 200)).expenses.find(({ id }) => id !== original.id)
    const target = list + '/' + duplicated.id
    await button(a, 'Редагувати витрату: ' + title).first().press('Enter')
    // The newest ID is not significant when both purchases share a creation second.
    editor = dialog(a, 'Редагувати витрату')
    await fill(editor, 'Мій варіант редагування', '18,09')
    let failedRosterReads = 0
    const failRoster = async (route) => {
      failedRosterReads++
      await route.fulfill({ status: 503, json: { error: { code: 'room_operation_failed' } } })
    }
    await a.route(base + active + '*', failRoster)
    const lostEdits = await Promise.all([drop(a, target, 'PATCH'), drop(a, list + '/' + original.id, 'PATCH')])
    const concurrentTitle = 'Пізніша зміна Данила'
    let edited
    try {
      await button(editor, 'Зберегти зміни').press('Enter')
      const winner = await Promise.race(lostEdits.map(async (operation, index) => ({ index, status: await operation.received })))
      check(winner.status === 200, 'Worker committed ambiguous edit')
      edited = winner.index === 0 ? target : list + '/' + original.id
      await json(a, edited, 200, 'PATCH', { ...fields, description: concurrentTitle, expectedRevision: 2 })
      await blocked(a, editor)
    } finally { lostEdits.forEach((operation) => operation.release()) }
    await review(editor).getByText(concurrentTitle, { exact: true }).waitFor()
    const acknowledge = button(review(editor), 'Переглянув зміни')
    await acknowledge.and(editor.locator('button:enabled')).waitFor()
    check(failedRosterReads > 0, 'A failed refresh does not block review when all profiles are already known')
    check(await field(editor, 'Назва витрати').inputValue() === 'Мій варіант редагування' &&
      await button(editor, 'Зберегти зміни').isDisabled() &&
      lostEdits.reduce((sum, operation) => sum + operation.statuses.length, 0) === 1, 'Edit reconciliation retains draft and reports current server values without replay')
    await Promise.all(lostEdits.map((operation) => operation.remove()))
    await a.unroute(base + active + '*', failRoster)
    await close(a, editor)
    await refresh(a, active, 'restored read')

    await button(a, 'Редагувати витрату: ' + concurrentTitle).press('Enter')
    editor = dialog(a, 'Редагувати витрату')
    await button(editor, 'Видалити витрату').press('Enter')
    const confirmation = dialog(a, 'Видалити витрату?')
    const lostDelete = await drop(a, edited, 'DELETE')
    try {
      await button(confirmation, 'Підтвердити видалення').press('Enter')
      check(await lostDelete.received === 200, 'Worker committed ambiguous delete')
      await blocked(a, confirmation)
    } finally { lostDelete.release() }
    await editor.getByRole('status').filter({ hasText: 'Цю витрату вже видалено' }).waitFor()
    check(await button(editor, 'Зберегти зміни').isDisabled() && lostDelete.statuses.length === 1, 'Reconciled deletion prevents another write')
    await lostDelete.remove()
    await close(a, editor)
    check((await json(a, edited, 200)).expense.deletedAt !== null && await role(a, 'heading', concurrentTitle).count() === 0, 'Tombstone is hidden from the list')
    const tombstone = (await json(b, edited, 200)).expense
    check(tombstone.revision === 4 && Object.keys(tombstone).sort().join() === 'deletedAt,id,revision,roomId',
      'The read-first delete returns the committed revision and compact identity')

    const other = (await json(foreign, '/api/session', 200)).guestId
    const mismatch = await a.request.get(base + list, { headers: { 'X-Expected-Guest-Id': other } })
    check(mismatch.status() === 409, 'Expected guest mismatch is rejected even for a real cookie')
    await a.context().addCookies((await foreign.context().storageState()).cookies)
    check((await refresh(a, active, 'identity replacement')).status() === 409, 'The single room observation rejects identity replacement')
    await role(a, 'heading', title).waitFor({ state: 'hidden' })
    check(await button(a, 'Додати витрату').count() === 0 &&
      (await json(a, '/api/session', 200)).guestId !== owner, 'Old guest data is no longer rendered')
    return { unavailableReads: true, ambiguousCreate: true, ambiguousEdit: true, ambiguousDelete: true, profileFailures: true, guestIsolation: true }
  } finally {
    await Promise.all(contexts.map((context) => context.close()))
  }
}
