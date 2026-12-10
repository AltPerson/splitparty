// Run against a disposable local Worker and D1.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const context = await page.context().browser().newContext({ viewport: { width: 390, height: 900 }, reducedMotion: 'reduce' })
  const tab = await context.newPage()
  const expect = (value, message) => { if (!value) throw new Error(message) }
  const button = (scope, name) => scope.getByRole('button', { name, exact: true })
  const json = async (url, status, method = 'GET', data) => {
    const response = await tab.request.fetch(base + url, { method, data, headers: { 'X-SplitParty-Finance': 'expense-allocation-v4', Origin: base } })
    expect(response.status() === status, method + ' ' + url + ' returned ' + response.status())
    return response.json()
  }
  const fmt = (amount) => (amount % 100 ? (amount / 100).toFixed(2).replace('.', ',') : String(amount / 100)) + ' ₴'
  try {
    await json('/api/session', 201, 'POST')
    const { room } = await json('/api/rooms', 201, 'POST', { name: 'Копійки без втрат', displayName: 'Данило' })
    const route = '/api/rooms/' + room.id
    const names = {}
    for (const displayName of ['Мая', 'Оля', 'Іра']) {
      const { id } = await json(route + '/participants', 201, 'POST', { displayName })
      names[id] = displayName
    }
    const ids = Object.keys(names)
    const withPayer = { [room.participantId]: 'Я', [ids[0]]: names[ids[0]], [ids[1]]: names[ids[1]] }
    const cases = [
      { description: 'Рівні копійки', amount: 300, shares: withPayer, cardLabel: 'По 1 ₴', formLabel: 'по 1 ₴' },
      { description: 'Одна зайва копійка', amount: 10000, shares: withPayer, cardLabel: '≈ 33,33 ₴', formLabel: '≈ 33,33 ₴' },
      { description: 'Нульові частки', amount: 1, shares: names, cardLabel: 'По 0 ₴', formLabel: 'по 0 ₴' },
      { description: 'Без участі платника', amount: 100, shares: names, cardLabel: '≈ 0,33 ₴', formLabel: '≈ 0,33 ₴' },
    ]
    for (const { description, amount, shares } of cases) {
      await json(route + '/expenses', 201, 'POST', { description, amount, payerId: room.participantId, consumerIds: Object.keys(shares).reverse() })
    }
    const listPath = url => url.pathname === route + '/expenses' && url.searchParams.get('include') === 'active'
    await tab.route(listPath, async (intercepted) => {
      const response = await intercepted.fetch()
      await intercepted.fulfill({ json: await response.json() })
    })
    await tab.goto(base + '/rooms/' + room.id)
    await tab.getByText(/Версії застосунку й сервера різняться/).waitFor()
    await tab.unroute(listPath)
    await button(tab, 'Перезавантажити сторінку').click()
    const card = (scope, title) => scope.locator('.expense-card').filter({ has: tab.getByRole('heading', { name: title, exact: true }) })
    const rounded = card(tab, cases[1].description)
    await rounded.waitFor()
    let retriedReads = 0
    await tab.route(listPath, async (intercepted) => {
      if (await tab.evaluate(() => globalThis.document.documentElement.dataset.retriedPolicy === 'yes')) {
        retriedReads++
        return intercepted.continue()
      }
      const cold = await intercepted.fetch({ url: base + route + '/expenses?include=active' })
      const data = await cold.json()
      data.expenses[0].allocationPolicy = 'legacy_id_v1'
      await intercepted.fulfill({ response: cold, json: data })
    })
    await context.setOffline(true)
    await tab.getByText('Немає мережі. Кімната оновиться після відновлення зв’язку.').waitFor()
    await context.setOffline(false)
    await tab.getByRole('heading', { name: 'Не вдалося завантажити витрати' }).waitFor()
    const retry = button(tab, 'Спробувати ще раз')
    // Keep the failure active during background reads. Restore the real response on the user's retry.
    await retry.evaluate(node => node.addEventListener('click', () => {
      node.ownerDocument.documentElement.dataset.retriedPolicy = 'yes'
    }, { capture: true, once: true }))
    await retry.click()
    await rounded.waitFor()
    expect(retriedReads > 0, 'Manual retry read the authorized expense list')
    await tab.unroute(listPath)
    await rounded.screenshot({ path: 'equal-split-card-390.png' })
    for (const { description, amount, shares, cardLabel, formLabel } of cases) {
      const current = card(tab, description)
      await current.locator('.expense-split-overview').getByText(cardLabel, { exact: true }).waitFor()
      const inclusion = room.participantId in shares ? 'включно зі мною' : 'без мене'
      expect((await current.locator('.expense-split').innerText()).includes(inclusion), 'Payer inclusion remains explicit')
      expect((await current.locator('.expense-amount').innerText()).replace(/\s/g, ' ') === fmt(amount), 'Expense total remains exact')
      await button(current, 'Редагувати витрату: ' + description).press('Enter')
      const editor = tab.getByRole('dialog').filter({ has: tab.getByRole('textbox', { name: 'Назва витрати' }) })
      const summary = editor.locator('.split-preview')
      await editor.getByText(`${fmt(amount)} · 3 людини · ${formLabel}`, { exact: true }).waitFor()
      expect(await summary.locator('details, ul').count() === 0, 'The editor shows one compact line without disclosure or participant cards')
      const rounding = amount !== 300
      const payerCoffee = /Копійки — за мною\. Може, хтось закине на каву/
      expect(await current.getByText(payerCoffee).count() === Number(rounding), 'The card shows the payer’s joke only for a positive remainder')
      expect(await summary.getByText(payerCoffee).count() === Number(rounding), 'The form shows the payer’s joke only for a positive remainder')
      if (amount === 10000) {
        expect(await current.locator('.rounding-payer-cost').count() === 0, 'Payer cost stays out of the transfer card')
        expect(await current.locator('.rounding-copy').evaluate((node) =>
          node.ownerDocument.defaultView.getComputedStyle(node).fontStyle) === 'italic', 'The rounding copy is italic')
      }
      if (amount === 10000) await editor.screenshot({ path: 'equal-split-editor-390.png' })
      await tab.keyboard.press('Escape')
      await editor.waitFor({ state: 'hidden' })
    }
    const previewPath = '**' + route + '/settlements/preview'
    await tab.route(previewPath, async (intercepted) => {
      const response = await intercepted.fetch()
      const data = await response.json()
      data.balances[0].balance++
      data.balances[1].balance--
      await intercepted.fulfill({ response, json: data })
    })
    await tab.getByRole('button',{name:/^Порахувати всі/}).click()
    const confirmation = tab.getByRole('dialog', { name: 'Порахувати всі витрати?', exact: true })
    await confirmation.getByText('Разом 104,01 ₴', { exact: true }).waitFor()
    await confirmation.getByText(/Не вдалося перевірити вибрані витрати/).waitFor()
    expect(await button(confirmation, 'Підтвердити розрахунок').isDisabled(), 'Wrong zero-sum balances block finalization')
    await tab.unroute(previewPath)
    await button(confirmation, 'Повторити перевірку').click()
    await card(confirmation, cases[1].description).getByText('≈ 33,33 ₴', { exact: true }).waitFor()
    const excluded = card(confirmation, cases[3].description)
    await excluded.getByText('Переказують (3) по 0,33 ₴', { exact: true }).waitFor()
    await excluded.getByText('Отримує 0,99 ₴', { exact: true }).waitFor()
    const zero = card(confirmation, cases[2].description)
    await zero.getByText(/Переказів немає — усю суму покриває платник/).waitFor()
    expect(await zero.locator('.expense-flow-direction').count() === 0, 'Zero shares do not produce an arrow')
    await confirmation.screenshot({ path: 'rounding-confirmation-390.png' })
    await button(confirmation, 'Підтвердити розрахунок').click()
    await confirmation.waitFor({ state: 'hidden' })
    await tab.getByRole('button', { name: /Вже пораховані/ }).click()
    const history = tab.getByRole('dialog', { name: 'Вже пораховані', exact: true })
    await button(history, 'Закрити вікно').focus()
    await tab.keyboard.press('Tab')
    // The transient toast is the next tab stop while visible. Focus pauses its timer.
    if (await button(history, 'Закрити сповіщення').and(history.locator(':focus')).count()) {
      await tab.keyboard.press('Tab')
    }
    await history.getByRole('region', { name: 'Список витрат' }).and(history.locator(':focus')).waitFor()
    const finalized = card(history, cases[3].description)
    await finalized.getByText('≈ 0,33 ₴', { exact: true }).waitFor()
    await finalized.getByText('Отримує 0,99 ₴', { exact: true }).waitFor()
    await tab.keyboard.press('Escape')
    await history.waitFor({ state: 'hidden' })
    for (const width of [320, 1440]) {
      await tab.setViewportSize({ width, height: 900 })
      await tab.getByRole('button', { name: /Вже пораховані/ }).click()
      const cardAtWidth = card(history, cases[1].description)
      await cardAtWidth.waitFor()
      expect(await cardAtWidth.evaluate((node) => node.scrollWidth <= node.clientWidth + 1), 'Rounding card has no horizontal overflow at ' + width)
      await cardAtWidth.screenshot({ path: 'rounding-history-' + width + '.png' })
      await tab.keyboard.press('Escape')
      await history.waitFor({ state: 'hidden' })
    }
    return { equal: true, rounded: true, zero: true, payerInclusion: true, compactEditor: true, preview: true,
      finalized: true, clientProtocolReload: true, immutablePolicyCache: true }
  } finally { await context.close() }
}
