// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner
async (page, financeHeaders) => {
  const origin = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = []
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const api = async (context, path, method = 'GET', data) => context.request.fetch(origin + path, {
    method, data, headers: await financeHeaders(context, origin, path, method),
  })
  const fresh = async () => {
    const context = await browser.newContext({ locale: 'uk-UA', viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce' })
    contexts.push(context)
    return context
  }

  async function fillEuroRoom(form, name) {
    await form.getByLabel('Назва кімнати').fill(name)
    await form.getByLabel('Як тебе називати?').fill('Оля')
    await form.getByLabel('Валюта', { exact: true }).selectOption('EUR')
  }

  async function checkMissingCurrencyReceipt() {
    const owner = await fresh()
    const tab = await owner.newPage()
    await tab.goto(origin + '/create')
    const form = tab.getByRole('dialog', { name: 'Створити кімнату' })
    const name = 'Кімната без валюти у відповіді'
    await fillEuroRoom(form, name)

    let roomId
    let writes = 0
    let readsAfterCommit = 0
    await tab.route(origin + '/api/rooms', async route => {
      if (route.request().method() === 'GET') {
        if (roomId) readsAfterCommit++
        return route.continue()
      }
      writes++
      const response = await route.fetch()
      const receipt = await response.json()
      check(response.status() === 201 && receipt.room.currency === 'EUR', 'The Worker committed the EUR room')
      roomId = receipt.room.id
      delete receipt.room.currency
      await route.fulfill({ status: 201, json: receipt })
    })

    const submit = form.getByRole('button', { name: 'Створити кімнату', exact: true })
    await submit.click()
    await form.getByRole('alert').filter({ hasText: /\S/ }).waitFor()
    const recovered = form.getByRole('link', { name: 'Відкрити кімнату · ' + name, exact: true })
    await recovered.waitFor()
    check(await recovered.getAttribute('href') === '/rooms/' + roomId, 'The membership check found the committed room')
    check(readsAfterCommit === 1 && writes === 1 && await submit.isDisabled(),
      'Missing currency on a EUR receipt requires one membership check and blocks a second write')
  }

  try {
    const owner = await fresh()
    const tab = await owner.newPage()
    await tab.goto(origin + '/create')
    const form = tab.getByRole('dialog', { name: 'Створити кімнату' })
    const currency = form.getByLabel('Валюта', { exact: true })
    check(await form.getByText('Усі витрати й підрахунки будуть у цій валюті.', { exact: true }).count() === 0,
      'Currency must not show explanatory copy under the selector')
    check(await currency.inputValue() === 'UAH', 'The form must default to UAH')
    check((await currency.locator('option').evaluateAll(options => options.map(option => option.value))).join(',') === 'UAH,EUR,USD,PLN',
      'The form must offer exactly the four approved currencies')
    await fillEuroRoom(form, 'Вихідні у Львові')
    await tab.screenshot({ path: 'room-currency-form.png' })
    const created = tab.waitForResponse(response => response.request().method() === 'POST' &&
      new globalThis.URL(response.url()).pathname === '/api/rooms' && response.status() === 201)
    await form.getByRole('button', { name: 'Створити кімнату', exact: true }).click()
    const { room, joinCode } = await (await created).json()
    check(room.currency === 'EUR', 'Creation must store the chosen currency')
    await tab.getByRole('heading', { name: 'Вихідні у Львові', exact: true }).waitFor()
    check(await tab.locator('.live-room-badges').getByText(/EUR|€/).count() === 0, 'Currency must not appear beside the room status')
    await tab.getByRole('button', { name: 'Додати витрату', exact: true }).click()
    const expenseForm = tab.getByRole('dialog', { name: 'Додати витрату', exact: true })
    await expenseForm.locator('.currency-suffix').filter({ hasText: '€' }).waitFor()
    await expenseForm.getByRole('button', { name: 'Закрити вікно', exact: true }).click()
    await expenseForm.waitFor({ state: 'hidden' })

    const member = await fresh()
    await api(member, '/api/session', 'POST')
    const joined = await (await api(member, '/api/invitations/join', 'POST', { code: joinCode, displayName: 'Ігор' })).json()
    check(Boolean(joined.participantId), 'A second participant must join before settlement')
    const roomApi = '/api/rooms/' + room.id
    for (const resource of ['/expenses?include=active', '/calculations']) {
      const stale = await owner.request.get(origin + roomApi + resource, {
        headers: { 'X-SplitParty-Finance': 'expense-allocation-v3' },
      })
      check(stale.status() === 409 && (await stale.json()).error.code === 'financial_client_update_required',
        'An old client must reload before reading currency-aware amounts')
    }
    const saved = await api(owner, roomApi + '/expenses', 'POST', {
      description: 'Кава й десерт', amount: 1250, payerId: room.participantId, consumerIds: [joined.participantId],
    })
    check(saved.status() === 201, 'Expense creation failed')
    await tab.reload()
    await tab.locator('.expense-amount').filter({ hasText: /^12,50\s*€$/ }).waitFor()
    await tab.screenshot({ path: 'room-currency-expense.png' })
    await tab.getByRole('button', { name: /^Порахувати всі/ }).click()
    const settlement = tab.getByRole('dialog', { name: 'Порахувати всі витрати?' })
    await settlement.getByRole('button', { name: 'Підтвердити розрахунок' }).click()
    await settlement.waitFor({ state: 'hidden' })
    await tab.getByRole('button', { name: 'Мої розрахунки', exact: true }).click()
    await tab.locator('.transfer-section-incoming .transfer-total').filter({ hasText: /^12,50\s*€$/ }).waitFor()
    check((await (await api(member, roomApi + '/calculations')).json()).room.currency === 'EUR',
      'Independent calculation reads must carry the room currency')

    for (const [code, symbol] of [['USD', '$'], ['PLN', 'zł'], [undefined, '₴']]) {
      const next = await fresh()
      await api(next, '/api/session', 'POST')
      const payload = { name: 'Перевірка валюти', displayName: 'Організатор' }
      check((await api(next, '/api/rooms', 'POST', { ...payload, currency: 'RUB' })).status() === 400, 'Unsupported currencies must be rejected')
      const response = await api(next, '/api/rooms', 'POST', { ...payload, ...(code && { currency: code }) })
      check(response.status() === 201, 'Valid currency or legacy creation must succeed')
      const { room } = await response.json()
      check(room.currency === (code ?? 'UAH'), 'Room currency does not match the request or legacy default')
      const viewer = await next.newPage()
      await viewer.goto(origin + '/rooms/' + room.id)
      await viewer.getByRole('button', { name: 'Додати витрату', exact: true }).click()
      await viewer.locator('.currency-suffix').filter({ hasText: symbol }).waitFor()
    }

    await checkMissingCurrencyReceipt()
  } finally {
    await Promise.all(contexts.map(context => context.close()))
  }
}
