// Run against a real local Worker and disposable D1.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = []
  const newTab = async () => {
    const context = await browser.newContext({ viewport: { width: 320, height: 700 }, reducedMotion: 'reduce' })
    context.setDefaultTimeout(12_000)
    contexts.push(context)
    return context.newPage()
  }
  const tab = await newTab()
  const button = (scope, name) => scope.getByRole('button', { name, exact: true })
  const dialog = (name) => tab.getByRole('dialog', { name, exact: true })
  const post = async (path, data) => {
    const response = await tab.request.post(base + path, { data, headers: await financeHeaders(tab, base, path, 'POST') })
    if (!response.ok()) throw new Error(path + ' returned ' + response.status())
    return response.json()
  }
  const show = async (target, url) => {
    await target.goto(url)
    await target.evaluate(() => { globalThis.document.documentElement.style.fontSize = '200%' })
  }
  const screens = []
  const checkFit = async (target, name, textSize = 32) => {
    await target.evaluate(() => globalThis.document.fonts.ready)
    const result = await target.evaluate(() => {
      const root = globalThis.document.documentElement
      const scope = globalThis.document.querySelector('dialog[open]') ?? root
      const regions = [scope, ...scope.querySelectorAll(
        'main, header, .button, .icon-button, .surface, .form-stack, .expense-section, .room-detail-content, summary, .people-roster li, .people-roster .person, .profile-actions',
      )]
      return {
        textSize: parseFloat(globalThis.getComputedStyle(root).fontSize),
        overflow: regions.filter(el => el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 2)
          .map(el => [el.tagName, el.className, el.clientWidth, el.scrollWidth]),
      }
    })
    if (result.textSize !== textSize || result.overflow.length) throw new Error(name + ' ' + JSON.stringify(result))
    screens.push(name)
  }
  const close = async (sheet) => {
    await tab.keyboard.press('Escape')
    await sheet.waitFor({ state: 'detached' })
  }
  const checkFieldFocus = async (field) => {
    const style = await field.evaluate((node) => {
      const css = globalThis.getComputedStyle(node)
      return { active: node.ownerDocument.activeElement === node, style: css.outlineStyle,
        width: parseFloat(css.outlineWidth), offset: parseFloat(css.outlineOffset) }
    })
    if (!style.active || style.style !== 'solid' || style.width < 2 || style.offset !== -style.width) {
      throw new Error('Expected one inset focus ring: ' + JSON.stringify(style))
    }
  }
  try {
    await show(tab, base)
    await tab.getByRole('heading', { name: 'Спільні витрати з друзями' }).waitFor()
    const code = tab.getByRole('textbox', { name: 'Є код кімнати?' })
    await code.click()
    await checkFieldFocus(code)
    await checkFit(tab, 'home')
    await show(tab, base + '/create')
    await button(tab, 'Створити кімнату').waitFor()
    await checkFit(tab, 'create')

    await post('/api/session')
    const { room, invitationUrl } = await post('/api/rooms', { name: 'Д'.repeat(80), displayName: 'Мая' })
    const path = '/api/rooms/' + room.id
    const { id: participantId } = await post(path + '/participants', { displayName: 'М'.repeat(80) })
    const { id: third } = await post(path + '/participants', { displayName: 'Іра' })
    await show(tab, base)
    await tab.getByRole('link', { name: 'Увійти до кімнати: ' + room.name, exact: true }).waitFor()
    await checkFit(tab, 'my rooms')
    const joiner = await newTab()
    await show(joiner, invitationUrl)
    await joiner.getByRole('heading', { name: 'Приєднатися до кімнати' }).waitFor()
    await joiner.getByRole('radio', { name: 'Створити свій профіль' }).check()
    const name = joiner.getByRole('textbox', { name: 'Як тебе називати?' })
    await name.focus()
    await checkFieldFocus(name)
    await checkFit(joiner, 'join')
    const add = async (description, consumers = [participantId]) => (await post(path + '/expenses', {
      description, amount: 100_000_000, payerId: room.participantId, consumerIds: consumers,
    })).expense
    const sealed = await add('В'.repeat(160))
    await add('Витрата з округленням', [room.participantId, participantId, third])
    await show(tab, base + '/rooms/' + room.id)
    await button(tab, 'Додати витрату').waitFor()
    await checkFit(tab, 'room')
    await tab.screenshot({ path: 'room-text-200-320.png' })

    await tab.getByRole('button', { name: /^Люди,/ }).press('Enter')
    await dialog('Люди').waitFor()
    await checkFit(tab, 'people')
    await close(dialog('Люди'))
    for (const [action, title] of [
      ['Видалити кімнату', 'Видалити кімнату?'],
      ['Запросити друзів', 'Запросити друзів'],
      ['Додати людину', 'Люди'],
      ['Додати витрату', 'Додати витрату'],
    ]) {
      if (title === 'Люди') await tab.getByRole('button',{name:/^Люди,/}).click()
      // The people dialog refreshes membership before enabling Add. Enter on a disabled target can activate Close.
      await tab.getByRole('button', { name: action, exact: true, disabled: false }).press('Enter')
      const sheet = dialog(title)
      await sheet.waitFor()
      if (title === 'Запросити друзів') await sheet.locator('code').first().waitFor()
      if (action === 'Додати людину') {
        const name = sheet.getByRole('textbox', { name: 'Ім’я або нікнейм' })
        await button(sheet, 'Закрити вікно').focus()
        await tab.keyboard.press('Tab')
        await checkFieldFocus(name)
        await sheet.screenshot({ path: 'room-add-person-focus-320.png' })
      }
      if (title === 'Додати витрату') {
        await sheet.getByRole('textbox', { name: 'Сума', exact: true }).fill('1000000')
        await sheet.locator('.split-preview').filter({ hasText: /333\s*333,33\s*₴/ }).waitFor()
        await sheet.getByText(/Залишок у 1 коп. покриваю Я/).waitFor()
      }
      await checkFit(tab, title)
      await close(sheet)
    }

    const freeName = 'Мая Дана Лада Ніна Яна Ліна Оля Зоя'
    const claimedName = 'Ганна Олена Марія Наталія Катерина Ірина'
    await post(path + '/participants', { displayName: freeName })
    await name.fill(claimedName)
    await button(joiner, 'Приєднатися').click()
    await joiner.waitForURL(base + '/rooms/' + room.id)
    await show(tab, base + '/rooms/' + room.id)
    const peopleButton = tab.getByRole('button', { name: /^Люди,/ })
    const people = dialog('Люди')
    const row = (displayName) => people.getByRole('listitem').filter({ has: tab.getByText(displayName, { exact: true }) })
    await peopleButton.press('Enter')
    await button(row(claimedName), 'Видалити учасника').waitFor()
    await button(row('М'.repeat(80)), 'Перейменувати вільний профіль').waitFor()
    const rename = button(row(freeName), 'Перейменувати вільний профіль')
    const remove = button(row(freeName), 'Видалити вільний профіль')
    await rename.focus()
    await tab.keyboard.press('Tab')
    await remove.and(tab.locator(':focus')).waitFor()
    for (const [scale, size] of [['200%', 32], ['100%', 16]]) {
      await tab.evaluate((value) => { globalThis.document.documentElement.style.fontSize = value }, scale)
      await checkFit(tab, 'people with one and two actions at ' + scale, size)
    }
    await button(row(claimedName), 'Видалити учасника').press('Enter')
    const kick = dialog('Видалити учасника?')
    await button(kick, 'Видалити учасника').press('Enter')
    await button(row(claimedName), 'Дозволити повернення').waitFor()
    await row(claimedName).getByText('Видалено з кімнати', { exact: true }).waitFor()
    await checkFit(tab, 'people with departed member at 100%', 16)
    await tab.evaluate(() => { globalThis.document.documentElement.style.fontSize = '200%' })
    await checkFit(tab, 'people with departed member at 200%')
    await close(people)

    await tab.getByRole('button',{name:/^Переглянути підрахунок|^Порахувати всі/}).press('Enter')
    const calculation = dialog('Порахувати всі витрати?')
    await button(calculation, 'Підтвердити розрахунок').waitFor()
    await calculation.getByText(/1 коп. округлення покриваю Я/).waitFor()
    await checkFit(tab, 'settlement confirmation')
    await button(calculation, 'Підтвердити розрахунок').click()
    await calculation.waitFor({state:'hidden'})
    await button(tab, 'Вже пораховані · 2').click()
    const history=dialog('Вже пораховані')
    await history.getByRole('heading',{name:sealed.description,exact:true}).waitFor()
    await checkFit(tab,'finalized history')
    await close(history)
    // At 200% the settlement notification can cover the keyboard target and receive Enter instead.
    await tab.locator('.notification').waitFor({ state: 'hidden' })
    await button(tab, 'Мої розрахунки').press('Enter')
    const balances = dialog('Мої розрахунки')
    const details = balances.getByText('Детальна інформація', { exact: true })
    await details.first().waitFor()
    if (await details.count() !== 2) throw Error('Expected both recipients at 200%')
    for (const label of await details.all()) await label.click()
    await balances.locator('.pair-explanation[open] .explanation-body').nth(1).waitFor()
    await balances.getByText(sealed.description, { exact: true }).first().waitFor()
    await balances.getByText('Витрата з округленням', { exact: true }).nth(1).waitFor()
    await checkFit(tab, 'expanded calculations')
    await close(balances)

    const { recoveryUrl } = await post('/api/recovery')
    await show(tab, recoveryUrl)
    await button(tab, 'Підтвердити перенесення').waitFor()
    await checkFit(tab, 'recovery')
    return { width: 320, textScale: 200, insetFieldFocus: true, screens }
  } finally {
    await Promise.all(contexts.map(context => context.close()))
  }
}
