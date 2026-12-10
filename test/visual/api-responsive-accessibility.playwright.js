// Run on a disposable local Worker/D1 preview.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = []
  const widths = [320, 390, 768, 1440, 2560]
  const check = (value, message) => { if (!value) throw new Error(message) }
  const button = (tab, name) => tab.getByRole('button', { name, exact: true })
  const heading = (tab, name) => tab.getByRole('heading', { name, exact: true })
  const focused = (tab, locator) => locator.and(tab.locator(':focus')).waitFor()
  const outline = (locator) => locator.evaluate((el) => el.ownerDocument.defaultView.getComputedStyle(el).outlineStyle)
  const client = async () => {
    const context = await browser.newContext({ viewport: { width: 320, height: 820 }, reducedMotion: 'reduce' })
    contexts.push(context)
    return context.newPage()
  }
  const request = async (tab, path, status, method = 'GET', data, headers = {}) => {
    const result = await tab.request.fetch(base + path, { method, data, headers: { 'X-SplitParty-Finance': 'expense-allocation-v4', Origin: base, ...headers } })
    check(result.status() === status, path + ' returned ' + result.status())
    return result.json()
  }
  const fits = (element) => element.evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && el.scrollLeft === 0)
  const within = (element) => element.evaluate((el) => {
    const box = el.getBoundingClientRect()
    const dialog = el.closest('dialog')?.getBoundingClientRect()
    return box.width > 0 && box.left >= (dialog?.left ?? 0) - 1 &&
      box.right <= (dialog?.right ?? el.ownerDocument.documentElement.clientWidth) + 1
  })
  const roomName = 'К'.repeat(80)
  const ownerName = 'А'.repeat(80)
  const longDescription = 'В'.repeat(160)

  try {
    const [owner, debtor, guest] = await Promise.all([client(), client(), client()])
    await owner.goto(base)
    const landing = heading(owner, 'Спільні витрати з друзями')
    const create = owner.getByRole('link', { name: 'Створити кімнату', exact: true })
    await focused(owner, landing)
    check(await outline(landing) === 'none', 'Initial title has no focus ring')
    await owner.reload()
    await focused(owner, landing)
    check(await outline(landing) === 'none', 'Reload keeps title focus without its ring')
    await owner.screenshot({ path: 'landing-320.png' })
    await create.click()
    const createDialog = owner.getByRole('dialog', { name: 'Створити кімнату', exact: true })
    await createDialog.waitFor()
    check(await createDialog.evaluate((dialog) => dialog.ownerDocument.defaultView.getComputedStyle(dialog, '::backdrop').backdropFilter !== 'none'),
      'Create dialog blurs the homepage')
    const cancelCreate = button(createDialog, 'Скасувати')
    const submitCreate = button(createDialog, 'Створити кімнату')
    check((await cancelCreate.boundingBox()).y > (await submitCreate.boundingBox()).y, 'Cancel appears below the create button')
    check((await cancelCreate.boundingBox()).width === (await submitCreate.boundingBox()).width, 'Cancel spans the full width of the create button')
    check(await owner.getByRole('link', { name: '← На головну', exact: true }).count() === 0, 'Create has one back action')
    await cancelCreate.press('Enter')
    await focused(owner, landing)
    await create.press('Enter')
    await focused(owner, button(createDialog, 'Закрити вікно'))
    await owner.keyboard.press('Tab')
    const nameInput = owner.getByRole('textbox', { name: 'Назва кімнати', exact: true })
    await focused(owner, nameInput)
    check(await outline(nameInput) !== 'none', 'Interactive input retains keyboard focus ring')

    for (const tab of [owner, debtor, guest]) await request(tab, '/api/session', 201, 'POST')
    const { room, joinCode } = await request(owner, '/api/rooms', 201, 'POST', { name: roomName, displayName: ownerName })
    const join = async (tab, displayName) =>
      (await request(tab, '/api/invitations/join', 201, 'POST', { code: joinCode, displayName })).participantId
    const debtorId = await join(debtor, 'Д'.repeat(80))
    const guestId = await join(guest, 'М'.repeat(80))
    const path = '/api/rooms/' + room.id
    const addExpense = async (description, amount, payerId) => (await request(owner, path + '/expenses', 201, 'POST', {
      description, amount, payerId, consumerIds: [debtorId],
    })).expense
    const seal = (...expenses) => request(owner, path + '/settlements', 201, 'POST', {
      confirmed: true, selection: expenses.map(({ id, revision }) => ({ expenseId: id, expectedRevision: revision })),
    })
    const expenses = [await addExpense(longDescription, 100_000_000, room.participantId),
      await addExpense('Ще одна витрата', 100_000_000, room.participantId), await addExpense('Спільні квитки', 151, guestId)]
    await debtor.goto(base + '/rooms/' + room.id)
    await heading(debtor, roomName).waitFor()

    for (const width of widths) {
      await debtor.setViewportSize({ width, height: 820 })
      check(await fits(debtor.locator('html')) && await within(heading(debtor, roomName)), 'Room header fits at ' + width)
      await button(debtor, 'Додати витрату').click()
      const editor = debtor.getByRole('dialog', { name: 'Додати витрату', exact: true })
      await editor.waitFor()
      check(await fits(editor) && await within(editor.locator('.expense-sheet-intro p span')), 'Expense sheet context fits at ' + width)
      await button(editor, 'Закрити вікно').click()
      await editor.waitFor({ state: 'hidden' })

    }
    await seal(...expenses)
    await debtor.getByText('Пораховано', { exact: true }).waitFor()
    for (const width of widths) {
      await debtor.setViewportSize({ width, height: 820 })
      const opener = button(debtor, 'Мої розрахунки')
      await opener.press('Enter')
      const dialog = debtor.getByRole('dialog', { name: 'Мої розрахунки', exact: true })
      const entry = dialog.locator('.calculation-pair').first()
      await entry.waitFor()
      check(await dialog.getByRole('checkbox').count() === 0, 'Calculation is read-only')
      for (const locator of [dialog, dialog.locator('.sheet-header'), dialog.locator('.room-detail-content')]) {
        check(await fits(locator), 'Calculations container fits at ' + width)
      }
      const close = button(dialog, 'Закрити вікно')
      for (const locator of [heading(dialog, 'Мої розрахунки'), close, entry,
        dialog.locator('.transfer-total').first()]) {
        check(await within(locator), 'Essential calculations controls fit at ' + width)
      }
      await close.focus()
      await debtor.keyboard.press('Tab')
      check(await dialog.locator(':focus').count() === 1, 'Tab remains in calculations')
      const tree = await dialog.ariaSnapshot()
      check(tree.includes('dialog "Мої розрахунки"') && tree.includes('button "Закрити вікно"'), 'Tree names the modal and its dismissal button')
      if (width === 320 || width === 1440) await dialog.screenshot({ path: `calculations-${width}.png` })
      await entry.getByText('Детальна інформація', { exact: true }).click()
      await entry.locator('.explanation-body li').first().waitFor()
      for (const locator of [entry, entry.locator('.explanation-body'), dialog.locator('.room-detail-content')]) {
        check(await fits(locator), 'Detailed explanation fits at ' + width)
      }
      await debtor.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      await focused(debtor, opener)
    }
    return { widths, longNames: 80, descriptionLength: 160, maximumKopecks: 100_000_000,
      realWorker: true, routeFocus: true, dialogFocus: true, accessibilityTree: true }
  } finally {
    await Promise.all(contexts.map((context) => context.close()))
  }
}
