// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders, roomFixture) => {
  const { base, check, role, newTab, expenseRoom, activateDuringExit, hold, waitForRequestStage, close } = roomFixture(page, financeHeaders)
  const button = (scope, label) => role(scope, 'button', label)
  const dialog = (tab, title) => role(tab, 'dialog', title)

  async function open(tab, action) {
    if (action === 'settle') {
      await tab.getByRole('button', { name: /^Порахувати всі/ }).click()
      const sheet = dialog(tab, 'Порахувати всі витрати?')
      const control = button(sheet, 'Підтвердити розрахунок')
      await control.and(sheet.locator('button:enabled')).waitFor()
      return { sheet, control }
    }
    const create = action === 'create'
    await button(tab, create ? 'Додати витрату' : 'Редагувати витрату: Продукти з ринку').click()
    const editor = dialog(tab, create ? 'Додати витрату' : 'Редагувати витрату')
    if (action === 'delete') {
      await button(editor, 'Видалити витрату').click()
      const sheet = dialog(tab, 'Видалити витрату?')
      return { sheet, control: button(sheet, 'Підтвердити видалення') }
    }
    await role(editor, 'textbox', 'Назва витрати').fill('Зупинка')
    await role(editor, 'textbox', 'Сума').fill('12')
    return { sheet: editor, control: button(editor, create ? 'Зберегти витрату' : 'Зберегти зміни') }
  }

  try {
    for (const [action, method, path] of [
      ['create', 'POST', '/expenses'], ['edit', 'PATCH', '/expenses/*'],
      ['delete', 'DELETE', '/expenses/*'], ['settle', 'POST', '/settlements'],
    ]) {
      const tab = await newTab({ width: 1280, height: 800 })
      await tab.emulateMedia({ reducedMotion: 'no-preference' })
      const url = await expenseRoom(tab, { single: true })
      const root = '/api' + new globalThis.URL(url).pathname
      const writes = []
      tab.on('request', request => {
        if (request.method() !== 'GET' && request.url().startsWith(base + root + '/') &&
          !request.url().endsWith('/settlements/preview')) writes.push(request.method())
      })
      await tab.goto(url)
      const cancelled = await open(tab, action)
      await activateDuringExit(tab, cancelled.sheet, cancelled.control)
      check(!writes.length, action + ' attempted a write after dismissal')

      // Dismissing the nested deletion leaves the editor open.
      if (action === 'delete') {
        await tab.keyboard.press('Escape')
        await dialog(tab, 'Редагувати витрату').waitFor({ state: 'hidden' })
      }
      const { sheet, control } = await open(tab, action)
      const write = await hold(tab, root + path, { method })
      try {
        await control.press('Enter')
        const status = await waitForRequestStage(write.received, action + ' never reached the Worker')
        check(status >= 200 && status < 300, action + ' failed to commit')
        await tab.keyboard.press('Escape')
        await tab.keyboard.press('Enter')
        check(await sheet.isVisible() && await button(sheet, 'Закрити вікно').isDisabled(), action + ' must stay locked')
      } finally {
        write.release()
      }
      await sheet.waitFor({ state: 'detached' })
      check(writes.join() === method && write.statuses.length === 1, action + ' must commit exactly once')
    }
  } finally {
    await close()
  }
}
