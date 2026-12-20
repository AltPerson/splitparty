// Run in independent contexts against a disposable, migrated Worker/D1.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders) => {
  const base = new globalThis.URL(page.url()).origin
  const contexts = []
  const check = (value, message) => { if (!value) throw new Error(message) }
  const role = (tab, kind, name) => tab.getByRole(kind, { name, exact: true })
  const button = (tab, name) => role(tab, 'button', name)
  const text = (tab, name) => role(tab, 'textbox', name)
  const tab = async (width) => {
    const context = await page.context().browser().newContext({ locale: 'uk-UA', viewport: { width, height: 800 }, reducedMotion: 'reduce' })
    contexts.push(context)
    context.setDefaultTimeout(10_000)
    return context.newPage()
  }
  const api = async (tab, path, method = 'GET', data, headers = {}) =>
    tab.request.fetch(base + path, { method, data, headers: { ...await financeHeaders(tab, base, path, method), ...headers } })
  const json = async (tab, path, status, method, data) => {
    const response = await api(tab, path, method, data)
    check(response.status() === status, method + ' ' + path + ' returned ' + response.status())
    return response.json()
  }
  const dialog = (tab, title) => role(tab, 'dialog', title)
  const alert = (container, phrase) => container.getByRole('alert').filter({ hasText: phrase }).waitFor()
  const status = (container, phrase) => container.getByRole('status').filter({ hasText: phrase }).waitFor()
  const card = (tab, name) => tab.locator('.expense-card').filter({ has: role(tab, 'heading', name) })
  const refresh = async (tab) => {
    const read = tab.waitForResponse((response) => new globalThis.URL(response.url()).searchParams.get('include') === 'active' && response.request().method() === 'GET')
    await tab.evaluate(() => {
      globalThis.dispatchEvent(new globalThis.Event('offline'))
      globalThis.dispatchEvent(new globalThis.Event('online'))
    })
    await read
  }
  const reopen = async (tab, name) => {
    await button(card(tab, name), 'Редагувати витрату: ' + name).press('Enter')
    const editor = dialog(tab, 'Редагувати витрату')
    await editor.waitFor()
    return editor
  }
  const fill = async (editor, name, amount) => {
    try {
      await text(editor, 'Назва витрати').fill(name)
      await text(editor, 'Сума').fill(amount)
    } catch (cause) { throw new Error('Could not fill expense draft: ' + name, { cause }) }
  }
  const close = async (tab, sheet) => {
    const title = await sheet.getAttribute('aria-labelledby')
    await sheet.locator('button[aria-label="Закрити вікно"]:enabled').first().waitFor()
    await tab.keyboard.press('Escape')
    await tab.locator('dialog[aria-labelledby="' + title + '"]').waitFor({ state: 'detached' })
  }
  const addPerson = async (tab, picker, name) => {
    await button(picker, 'Додати нову людину').press('Enter')
    const form = dialog(tab, 'Як звати цю людину?')
    await text(form, 'Ім’я або нікнейм').fill(name)
    const add = button(form, 'Додати')
    check(await add.locator('svg').count() === 0, 'Nested add uses a text-only button')
    await add.press('Enter')
    await form.waitFor({ state: 'hidden' })
    const status = picker.getByRole('status').filter({ hasText: 'Людину додано.' })
    await status.waitFor({ state: 'attached' })
    check(await status.evaluate((node) => node.classList.contains('sr-only')), 'Picker success is not shown as a second visual message')
  }
  const overflow = async (tab) =>
    check(await tab.locator('html').evaluate((node) => node.scrollWidth <= node.clientWidth + 1), 'Room fits viewport')
  const focusRoom = (tab) => tab.evaluate(() => {
    const document = globalThis.document
    for (const state of ['hidden', 'visible']) {
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: state })
      document.dispatchEvent(new globalThis.Event('visibilitychange', { bubbles: true }))
    }
    Reflect.deleteProperty(document, 'visibilityState')
  })

  try {
    const a = await tab(1440)
    const b = await tab(320)
    const outsider = await tab(390)
    const roomName = 'Кімната для спільних витрат'
    await a.routeWebSocket('**/live', () => {})
    await a.goto(base + '/create')
    await text(a, 'Назва кімнати').fill(roomName)
    await text(a, 'Як тебе називати?').fill('Іра')
    await button(a, 'Створити кімнату').press('Enter')
    await role(a, 'heading', roomName).waitFor()
    await role(a, 'heading', 'Поки немає витрат').waitFor()
    const path = '/api' + new globalThis.URL(a.url()).pathname
    const list = path + '/expenses'
    const { room } = await json(a, path, 200)
    const { joinCode } = await json(a, path + '/invitation', 200)
    await b.goto(base)
    await text(b, 'Є код кімнати?').fill(joinCode)
    await button(b, 'Приєднатися до кімнати').press('Enter')
    const createProfile = role(b, 'radio', 'Створити свій профіль')
    if (await createProfile.count()) await createProfile.check()
    await text(b, 'Як тебе називати?').fill('Данило')
    const [joined] = await Promise.all([
      b.waitForResponse(response => response.url() === base + '/api/invitations/join' && response.request().method() === 'POST'),
      button(b, 'Приєднатися').press('Enter'),
    ])
    check(joined.status() === 201 && (await joined.json()).roomId === room.id, 'Worker confirmed membership in this room')
    await b.waitForURL(base + '/rooms/' + room.id)
    await role(b, 'heading', roomName).waitFor()
    const member = (await json(b, path, 200)).room

    await button(b, 'Додати витрату').press('Enter')
    const draft = dialog(b, 'Додати витрату')
    await fill(draft, 'Незбережена чернетка', '12,03')
    await button(draft, 'Додати до витрати').press('Enter')
    const consumers = dialog(b, 'Хто ділить витрату?')
    await addPerson(b, consumers, 'Мая')
    check(await role(consumers, 'checkbox', 'Мая').isChecked(), 'Server-created person is selected in consumer picker')
    const maya = (await json(a, path, 200)).participants.find(({ displayName }) => displayName === 'Мая')
    check(maya && !maya.claimed, 'Unclaimed profile persisted independently of the draft')
    await button(consumers, 'Готово').press('Enter')
    await consumers.waitFor({ state: 'hidden' })
    const amountField = text(draft, 'Сума')
    check(await amountField.getAttribute('enterkeyhint') === 'next', 'The amount field advertises Next')
    await text(draft, 'Назва витрати').press('Enter')
    check(await amountField.evaluate((node) => node === node.ownerDocument.activeElement), 'Next from the name focuses the amount')
    await amountField.press('Enter')
    const payer = dialog(b, 'Хто оплатив?')
    await payer.waitFor()
    check((await json(a, list, 200)).expenses.length === 0, 'Next from the amount did not create an expense')
    await addPerson(b, payer, 'Оля')
    check(await role(payer, 'radio', 'Оля').isChecked(), 'Server-created person is selected in payer picker')
    check(await payer.getByRole('radio', { checked: true }).count() === 1, 'Only one payer is selected')
    await button(payer, 'Готово').press('Enter')
    await payer.waitFor({ state: 'hidden' })
    await button(draft, 'Змінити платника').and(b.locator(':focus')).waitFor()
    check(await text(draft, 'Назва витрати').inputValue() === 'Незбережена чернетка' &&
      await text(draft, 'Сума').inputValue() === '12,03', 'Nested dialogs preserve the expense draft')
    await close(b, draft)
    check((await json(a, list, 200)).expenses.length === 0, 'Cancelling draft did not save an expense')
    check((await json(a, path, 200)).participants.some(({ displayName }) => displayName === 'Оля'), 'Cancelling draft leaves the new roster profile')
    for (let n = 1; n <= 6; n++) await json(a, path + '/participants', 201, 'POST', { displayName: 'Гість ' + n })
    await refresh(a)
    await a.getByRole('button', { name: /^Люди, 10 / }).waitFor()
    await button(a, 'Додати витрату').press('Enter')
    const create = dialog(a, 'Додати витрату')
    const save = button(create, 'Зберегти витрату')
    check(await save.locator('svg').count() === 0, 'The create form has a text-only save action')
    await fill(create, 'Квитки до музею', '0,001')
    await save.press('Enter')
    await alert(create, 'Введи суму')
    await text(create, 'Сума').fill('10,03')
    const remove = create.getByRole('button', { name: /^Прибрати з витрати:/ }).first()
    const removedName = await remove.innerText()
    await remove.press('Enter')
    await button(create, 'Прибрати з витрати: ' + removedName).waitFor({ state: 'detached' })
    const consumerPicker = button(create, 'Додати до витрати')
    check(await consumerPicker.evaluate((node) => node === node.ownerDocument.activeElement), 'Removal moves focus to the consumer picker')
    await consumerPicker.press('Enter')
    const many = dialog(a, 'Хто ділить витрату?')
    check(!(await role(many, 'checkbox', removedName).isChecked()), 'Removing a chip deselects the profile in the picker')
    await button(many, 'Зняти всіх').press('Enter')
    await button(many, 'Готово').press('Enter')
    await many.waitFor({ state: 'hidden' })
    check(await save.isDisabled(), 'Empty consumer selection blocks save')
    await button(create, 'Додати до витрати').click()
    await role(many, 'searchbox', 'Пошук за іменем').fill('гість')
    await button(many, 'Вибрати знайдених').press('Enter')
    await role(many, 'searchbox', 'Пошук за іменем').fill('мая')
    await button(many, 'Вибрати знайдених').press('Enter')
    await role(many, 'searchbox', 'Пошук за іменем').fill('')
    check(await role(many, 'checkbox', 'Гість 6').isChecked() && await role(many, 'checkbox', 'Мая').isChecked(),
      'Filtered bulk selection preserves other selected profiles')
    await button(many, 'Готово').press('Enter')
    await many.waitFor({ state: 'hidden' })
    await save.press('Enter')
    await create.waitFor({ state: 'hidden' })
    const [expense] = (await json(a, list, 200)).expenses
    check(expense.amount === 1003 && expense.payerId === room.participantId && expense.consumerIds.length === 7 &&
      !expense.consumerIds.includes(room.participantId) && expense.consumerIds.includes(maya.id), 'API persisted exact kopecks and unclaimed shares without payer')
    await refresh(b)
    const first = card(b, expense.description)
    await first.waitFor()
    check((await first.innerText()).includes('без платника'), 'Expense card explains payer exclusion')
    check(await first.getByText('≈ 1,43 ₴', { exact: true }).isVisible(), 'The card marks the summary approximate when the payer covers a remainder')
    await overflow(a)
    await overflow(b)
    await b.screenshot({ path: '05b3-expense-room-320.png', animations: 'disabled' })
    await first.getByRole('button', { name: 'Ще 3 людини' }).click()
    const participants = first.getByRole('dialog', { name: 'Учасники (7)', exact: true })
    await participants.getByText('Гість 6', { exact: true }).waitFor()
    check(await participants.getByRole('listitem').count() === 7 && await first.locator('.expense-flow-senders > li').count() === 4,
      'Large split shows every share without changing the card')
    await button(participants, 'Закрити список учасників').click()
    await participants.waitFor({ state: 'hidden' })

    check(!await button(first, 'Редагувати витрату: ' + expense.description).count(), 'Only the author may edit this expense')
    // Open a second independent tab of the author for conflicting revisions.
    await b.context().addCookies((await a.context().storageState()).cookies)
    await b.routeWebSocket('**/live', () => {})
    await b.reload()
    const older = await reopen(a, expense.description)
    const newer = await reopen(b, expense.description)
    let failedRosterReads = 0
    const failRoster = async (route) => {
      failedRosterReads++
      await route.fulfill({ status: 503, json: { error: { code: 'room_operation_failed' } } })
    }
    await a.route(base + list + '?include=active*', failRoster)
    await fill(older, 'Чернетка Іри', '22,01')
    await fill(newer, 'Квитки й екскурсія', '12,00')
    await text(newer, 'Сума').press('Enter')
    const editPayer = dialog(b, 'Хто оплатив?')
    await editPayer.waitFor()
    check((await json(b, list + '/' + expense.id, 200)).expense.revision === expense.revision,
      'Next from the amount did not save the edit')
    await close(b, editPayer)
    await button(newer, 'Додати до витрати').press('Enter')
    const included = dialog(b, 'Хто ділить витрату?')
    await role(included, 'checkbox', 'Я').check()
    await addPerson(b, included, 'Нова людина')
    check(await role(included, 'checkbox', 'Нова людина').isChecked(), 'The other guest adds and selects a new participant')
    await button(included, 'Готово').press('Enter')
    await included.waitFor({ state: 'hidden' })
    await button(newer, 'Зберегти зміни').press('Enter')
    await newer.waitFor({ state: 'hidden' })
    const detail = list + '/' + expense.id
    const edited = (await json(a, detail, 200)).expense
    const newParticipant = (await json(b, path, 200)).participants.find(({ displayName }) => displayName === 'Нова людина')
    check(edited.revision === 2 && edited.amount === 1200 && edited.consumerIds.includes(room.participantId) &&
      edited.consumerIds.includes(newParticipant.id), 'Second guest edits and includes payer and newly added participant')
    const background = a.waitForResponse((response) => response.url().startsWith(base + list + '?include=active') && response.request().method() === 'GET')
    await focusRoom(a)
    await background
    check(await text(older, 'Назва витрати').inputValue() === 'Чернетка Іри', 'Background refresh preserves draft')
    const staleReply = a.waitForResponse((response) => response.url() === base + detail && response.request().method() === 'PATCH')
    await button(older, 'Зберегти зміни').press('Enter')
    const stale = await staleReply
    check(stale.status() === 409 && stale.request().postDataJSON().expectedRevision === 1, 'Stale editor kept the opened revision')
    const review = older.getByRole('region', { name: 'Перевірка витрати' })
    const acknowledge = button(review, 'Переглянув зміни')
    await acknowledge.waitFor()
    await older.locator('button[aria-label="Закрити вікно"]:enabled').first().waitFor()
    check(failedRosterReads > 0 && await acknowledge.isDisabled(), 'A failed roster refresh blocks acknowledgement of an unseen participant change')
    check(await review.getByText('Квитки й екскурсія', { exact: true }).count() === 0,
      'Incomplete participant data is withheld from the review')
    check(await button(older, 'Зберегти зміни').isDisabled() && await button(older, 'Видалити витрату').isDisabled(),
      'Incomplete review blocks both expense mutations')
    const refreshRoster = button(review, 'Оновити список людей')
    const readsBeforeRetry = failedRosterReads
    await refreshRoster.click()
    await older.getByRole('alert').filter({ hasText: 'Не вдалося оновити список людей' }).waitFor()
    check(failedRosterReads > readsBeforeRetry && await acknowledge.isDisabled(), 'Failed explicit retry leaves acknowledgement blocked')
    await a.unroute(base + list + '?include=active*', failRoster)
    await refreshRoster.click()
    await review.getByText('Квитки й екскурсія', { exact: true }).waitFor()
    await review.getByRole('list', { name: 'Частки витрати' }).getByText('Нова людина', { exact: true }).waitFor()
    check(await button(older, 'Зберегти зміни').isDisabled() && await text(older, 'Сума').inputValue() === '22,01',
      'Conflict shows latest values, retains draft and requires acknowledgement')
    await a.screenshot({ path: '05b3-expense-conflict-1440.png', animations: 'disabled' })
    const beforeAck = (await json(a, detail, 200)).expense
    check(beforeAck.revision === 2 && beforeAck.description === 'Квитки й екскурсія', 'Rejected stale write preserves the committed edit')
    await acknowledge.click()
    const resubmitted = a.waitForResponse((response) => response.url() === base + detail && response.request().method() === 'PATCH')
    await button(older, 'Зберегти зміни').click()
    const applied = await resubmitted
    const accepted = applied.request().postDataJSON()
    check(applied.status() === 200 && accepted.expectedRevision === 2, 'Only explicit complete review adopts revision 2')
    check(accepted.description === 'Чернетка Іри' && accepted.amount === 2201 && accepted.payerId === expense.payerId &&
      [...accepted.consumerIds].sort().join() === [...expense.consumerIds].sort().join(), 'Complete review preserves every draft field')
    await older.waitFor({ state: 'hidden' })
    await Promise.all([a.reload(), b.reload()])
    await Promise.all([card(a, 'Чернетка Іри').waitFor(), card(b, 'Чернетка Іри').waitFor()])
    check((await json(b, detail, 200)).expense.revision === 3, 'Reviewed update persists across reloads')

    const otherEditor = await reopen(b, 'Чернетка Іри')
    const deleting = await reopen(a, 'Чернетка Іри')
    await button(deleting, 'Видалити витрату').press('Enter')
    let confirm = dialog(a, 'Видалити витрату?')
    await confirm.getByText(/Чернетка Іри/).waitFor()
    await button(confirm, 'Скасувати').press('Enter')
    await confirm.waitFor({ state: 'hidden' })
    check((await json(b, detail, 200)).expense.deletedAt === null, 'Cancelled confirmation leaves record active')
    await button(deleting, 'Видалити витрату').press('Enter')
    confirm = dialog(a, 'Видалити витрату?')
    await button(confirm, 'Підтвердити видалення').press('Enter')
    await deleting.waitFor({ state: 'hidden' })
    await role(a, 'heading', 'Поки немає витрат').waitFor()
    // Reconnection refresh runs while the other editor is still open.
    await b.context().setOffline(true)
    await b.waitForFunction(() => !globalThis.navigator.onLine)
    const reconnected = b.waitForResponse((response) => response.url().startsWith(base + list + '?include=active') && response.request().method() === 'GET')
    await b.context().setOffline(false)
    await reconnected
    await status(otherEditor, 'Цю витрату вже видалено')
    check(await button(otherEditor, 'Зберегти зміни').isDisabled() && await button(otherEditor, 'Видалити витрату').count() === 0,
      'Remote deletion disables stale editor actions')
    await close(b, otherEditor)
    await role(b, 'heading', 'Поки немає витрат').waitFor()
    const dead = (await json(b, detail, 200)).expense
    check(dead.deletedAt !== null && dead.revision === 4, 'Deletion preserves a newer tombstone')
    check(Object.keys(dead).sort().join() === 'deletedAt,id,revision,roomId', 'Recovery exposes only the compact tombstone')
    check((await api(b, path + '/audit')).status() === 404, 'Retired expense audit is unavailable')

    await json(outsider, '/api/session', 201, 'POST')
    check((await api(outsider, list)).status() === 404, 'Outsider cannot read room expenses')
    const outside = (await json(outsider, '/api/rooms', 201, 'POST', { name: 'Інша кімната', displayName: 'Тарас' })).room
    const fields = { description: 'Історична витрата', amount: 803, payerId: room.participantId, consumerIds: [room.participantId, member.participantId] }
    check((await api(a, list, 'POST', { ...fields, consumerIds: [outside.participantId] })).status() === 400, 'Cross-room participant rejected')
    const history = (await json(a, list, 201, 'POST', fields)).expense
    await refresh(b)
    const beforeFinal = await reopen(b, history.description)
    await json(a, path + '/settlements', 201, 'POST', { selection: [{ expenseId: history.id, expectedRevision: 1 }], confirmed: true })
    const conflicting = b.waitForResponse((response) => response.url() === base + list + '/' + history.id && response.request().method() === 'PATCH')
    await button(beforeFinal, 'Зберегти зміни').press('Enter')
    check((await conflicting).status() === 409, 'Server rejects writes to expenses finalized while editor is open')
    await status(beforeFinal, 'Цю витрату вже пораховано')
    check(await button(beforeFinal, 'Зберегти зміни').isDisabled(), 'Finalized editor becomes read-only')
    await close(b, beforeFinal)
    check(await button(b, 'Додати витрату').count() === 0, 'Final room hides expense creation')
    await button(b, 'Вже пораховані · 1').press('Enter')
    const historySheet = dialog(b, 'Вже пораховані')
    await role(historySheet, 'heading', history.description).waitFor()
    check(await historySheet.getByRole('button', { name: /Редагувати|Видалити/ }).count() === 0, 'Finalized history is read-only')

    const outsideList = '/api/rooms/' + outside.id + '/expenses'
    const single = { description: 'Витрата для ліміту', amount: 1, payerId: outside.participantId, consumerIds: [outside.participantId] }
    const lifetime = (await json(outsider, outsideList, 201, 'POST', { ...single, description: 'Прихований запис' })).expense
    await json(outsider, outsideList + '/' + lifetime.id, 200, 'DELETE', { expectedRevision: 1 })
    for (let offset = 0; offset < 50; offset += 10) {
      await Promise.all(Array.from({ length: 10 }, () => json(outsider, outsideList, 201, 'POST', single)))
    }
    check((await api(outsider, outsideList, 'POST', single)).status() === 409, 'The 51st occupied slot is refused')
    await outsider.goto(base + '/rooms/' + outside.id)
    await status(outsider, 'Усі 50 місць для витрат зайняті')
    check(await button(outsider, 'Додати витрату').isDisabled() && await outsider.locator('.expense-card').count() === 50,
      'The UI applies the occupied-slot limit and shows only live records')
    check(await role(outsider, 'heading', 'Прихований запис').count() === 0, 'Tombstone stays hidden at capacity')
    return { multiUser: true, revisions: true, tombstone: true, allocations: true, refresh: true, finalized: true, closed: true, occupiedLimit: true, viewports: [320, 390, 1440] }
  } finally {
    await Promise.all(contexts.map((context) => context.close()))
  }
}
