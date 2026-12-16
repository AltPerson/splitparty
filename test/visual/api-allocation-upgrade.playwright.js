// Seed a disposable database with prepareAllocationUpgrade before starting the Worker.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders) => {
  const base = new globalThis.URL(page.url()).origin
  const contexts = await Promise.all([390, 1440].map(width =>
    page.context().browser().newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' })))
  const expect = (value, message) => { if (!value) throw new Error(message) }
  const id = (n) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0')
  const root = '/api/rooms/' + id(102)
  const button = (scope, name) => scope.getByRole('button', { name, exact: true })
  try {
    const [ada, ben] = await Promise.all(contexts.map(async (context, index) => {
      await context.addCookies([{ name: 'splitparty-dev', value: (index === 0 ? 'A' : 'B').repeat(43), url: base }])
      return context.newPage()
    }))
    const write = async (tab, path, data, method = 'POST', status = 201, extra = {}) => {
      const response = await tab.request.fetch(base + path, { method, data, headers: { ...await financeHeaders(tab, base, path, method), ...extra } })
      expect(response.status() === status, method + ' returned ' + response.status() + ' at ' + path)
      return response.json()
    }
    const closedRoom = '/rooms/' + id(112)
    await Promise.all([ada, ben].map(async (tab) => {
      const closed = '/api' + closedRoom
      const { expenses } = await write(tab, closed + '/expenses', undefined, 'GET', 200)
      const [archived] = expenses
      expect(expenses.length === 1 && archived.amount === 101 && archived.settlementRoundId === null &&
        archived.allocationPolicy === 'legacy_id_v1' && archived.payerId === id(113) &&
        archived.consumerIds.length === 1 && archived.consumerIds[0] === id(116), 'Upgrade preserves the distinct consumer and unassigned expense')
      const { rounds } = await write(tab, closed + '/settlements', undefined, 'GET', 200)
      const summary = await write(tab, closed + '/calculations', undefined, 'GET', 200)
      expect(rounds.length === 0 && !summary.hasFinalized && summary.pairs.length === 0, 'Unassigned expense never enters sealed history or either member’s debt')
      await tab.goto(base + closedRoom)
      await tab.getByRole('heading', { name: 'Витрати в архіві', exact: true }).waitFor()
      expect(await tab.getByRole('button', { name: /Вже пораховані/ }).count() === 0 &&
        await tab.getByText('Усі витрати пораховані.', { exact: true }).count() === 0, 'Closed room does not claim sealed expenses')
      await button(tab, 'Історія витрат').click()
      const history = tab.getByRole('dialog', { name: 'Історія витрат', exact: true })
      await history.getByText('Archived without a round', { exact: true }).waitFor()
      await history.getByText('Ці витрати були збережені без підрахунку. Доступні лише для перегляду.', { exact: true }).waitFor()
      expect(await history.getByRole('heading', { name: /Підрахунок №/ }).count() === 0 &&
        await history.getByRole('button', { name: /Редагувати витрату/ }).count() === 0, 'Archived history is distinct and read-only')
      await tab.keyboard.press('Escape')
      await history.waitFor({ state: 'hidden' })
      await button(tab, 'Мої розрахунки').click()
      const calculations = tab.getByRole('dialog', { name: 'Мої розрахунки', exact: true })
      await calculations.getByText('У цій кімнаті немає витрат для підрахунку', { exact: true }).waitFor()
      expect(await calculations.getByRole('checkbox').count() === 0, 'Archived unassigned item has no payment action')
    }))
    const activeRead = base + root + '/expenses?include=active*'
    await ada.route(activeRead, route => route.fulfill({ status:503, json:{ error:{ code:'read_failed' } } }))
    await Promise.all([ada, ben].map(tab => tab.goto(base + '/rooms/' + id(102))))
    await ada.getByRole('heading', { name:'Не вдалося завантажити витрати' }).waitFor()
    expect(!await ada.locator('.live-room-badges').getByText('Пораховано').count(), 'A failed read does not imply completion')
    await ada.unroute(activeRead)
    await button(ada, 'Спробувати ще раз').click()
    await ada.getByRole('heading', { name:'Стара відкрита витрата' }).waitFor()
    const rejected = await write(ada, root + '/expenses', {
      description:'Нова витрата', amount:10102, payerId:id(103), consumerIds:[id(103),id(104),id(105)],
    }, 'POST', 409)
    expect(rejected.error.code === 'beta_finalized', 'An existing sealed round protects migrated room finances')
    await ben.getByRole('button', { name: /Вже пораховані/ }).click()
    const history = ben.getByRole('dialog', { name: 'Вже пораховані', exact: true })
    const old = history.locator('.expense-card').filter({ has: ben.getByRole('heading', { name: 'Старий підрахунок', exact: true }) })
    await old.getByText('≈ 33,33 ₴', { exact: true }).waitFor()
    expect(await old.locator('.expense-rounding-note').count() === 0, 'Sealed legacy allocation remains unchanged')
    await ben.keyboard.press('Escape')

    await button(ben, 'Мої розрахунки').click()
    const calculations = ben.getByRole('dialog', { name: 'Мої розрахунки', exact: true })
    await calculations.getByText('Мені переказати', { exact: true }).waitFor()
    const {pairs} = await write(ben, root + '/calculations', undefined, 'GET', 200)
    const pair = pairs.find(({peer}) => peer.id === id(103))
    expect(pair?.incoming === 3334 && pair.outgoing === 0, 'Historical sealed shares retain their exact value')
    expect(pair.contributions.every(item => item.allocationPolicy === 'legacy_id_v1'), 'Historical allocation policy remains stable')
    await ben.keyboard.press('Escape')
    await calculations.waitFor({ state:'hidden' })
    expect(await button(ben, 'Додати витрату').isDisabled(), 'Sealed history blocks new purchases')
    expect(!await ada.locator('.expense-card-actions').count(), 'A non-author has no mutation buttons')
    const memberPreview = ada.waitForResponse(base + root + '/settlements/preview')
    await button(ada, 'Переглянути підрахунок').click()
    expect((await memberPreview).ok() && !await button(ada, 'Підтвердити розрахунок').count(), 'A member can preview only')

    await button(ben, 'Редагувати витрату: Стара відкрита витрата').click()
    const editor = ben.getByRole('dialog', { name:'Редагувати витрату' })
    await button(editor, 'Додати до витрати').click()
    const picker = ben.getByRole('dialog', { name:'Хто ділить витрату?' })
    await picker.waitFor()
    expect(!await button(picker, 'Додати нову людину').count(), 'A prior seal keeps profile creation locked')
    await button(picker, 'Готово').click()
    await editor.getByRole('textbox', { name:'Назва витрати' }).fill('Updated')
    await button(editor, 'Зберегти зміни').click()
    await editor.waitFor({ state:'hidden' })
    await button(ben, 'Редагувати витрату: Updated').waitFor()
    const reconnect = () => ada.evaluate(() => {
      globalThis.dispatchEvent(new globalThis.Event('offline'))
      globalThis.dispatchEvent(new globalThis.Event('online'))
    })
    await reconnect()
    await button(ada, 'Оновити підрахунок').click()
    await ada.getByRole('dialog').getByRole('heading', { name:'Updated' }).waitFor()
    await ada.keyboard.press('Escape')
    await button(ada, 'Вже пораховані · 1').click()
    const openHistory = ada.getByRole('dialog', { name:'Вже пораховані', exact:true })
    await openHistory.getByText('Старий підрахунок', { exact:true }).waitFor()
    await ben.locator('.notification').waitFor({ state:'hidden' })
    await button(ben, 'Порахувати всі').click()
    await ben.getByText('Разом 1,01 ₴', { exact:true }).waitFor()
    const writes = []
    await ben.route(base + root + '/settlements', async route => {
      if (route.request().method() !== 'POST') return route.fallback()
      writes.push((await route.fetch()).status())
      await ben.context().setOffline(true)
      await route.abort()
    })
    await button(ben, 'Підтвердити розрахунок').click()
    const status = ben.getByRole('dialog', { name:'Стан підрахунку', exact:true })
    const unresolved = status.getByRole('alert').filter({ hasText:'Не вдалося визначити результат' })
    await unresolved.waitFor({ timeout:5000 })
    expect(writes.length === 1 && writes[0] === 201, 'The Worker committed before going offline')
    await ben.keyboard.press('Escape')
    await status.waitFor({ state:'hidden' })
    await button(ben, 'Перевірити стан підрахунку').click()
    await button(status, 'Оновити стан').click()
    await unresolved.waitFor({ timeout:5000 })
    expect(!await button(status, 'Переглянув стан').count(), 'Offline review cannot dismiss the uncertainty')
    await ben.context().setOffline(false)
    await ben.waitForFunction(() => globalThis.navigator.onLine)
    await button(status, 'Оновити стан').click()
    await ben.getByText(/Усі вибрані витрати збережено разом у підрахунку №2/).waitFor()
    await reconnect()
    await openHistory.getByRole('heading', { name:'Підрахунок №2' }).waitFor()
    expect(await openHistory.locator('.expense-card').count() === 2, 'An open history refreshes both rounds exactly once')
    await openHistory.getByText('Старий підрахунок', { exact:true }).waitFor()
    await openHistory.getByText('Updated', { exact:true }).waitFor()
    await button(ben, 'Переглянув стан').click()
    await ben.reload()
    await button(ben, 'Вже пораховані · 2').click()
    await history.getByRole('heading', { name:'Підрахунок №2' }).waitFor()
    await history.getByText('Updated', { exact:true }).waitFor()
    await old.getByText('≈ 33,33 ₴', { exact:true }).waitFor()
    const total = await write(ben, root + '/calculations', undefined, 'GET', 200)
    expect(total.pairs.find(p => p.peer.id === id(103))?.incoming === 3368 &&
      total.pairs.find(p => p.peer.id === id(105))?.incoming === 3366, 'Both rounds counted once after reload')
    expect(writes.length === 1 && writes[0] === 201, 'No replay after a lost confirmation')

    for (const count of [50, 51, 100]) {
      await page.context().addCookies([{ name:'splitparty-dev', value:String(count).padStart(43, 'C'), url:base }])
      await page.goto(base + '/rooms/' + id(2000 + count))
      const pending = page.locator('.pending-expense-list .expense-card')
      const size = count === 100 ? 99 : count
      await pending.nth(size - 1).waitFor({ state:'attached' })
      await page.reload()
      await pending.nth(size - 1).waitFor({ state:'attached' })
      expect(await pending.count() === size && await button(page, 'Додати витрату').isDisabled(), 'Full migrated list and no new slots')
      await button(page, 'Порахувати всі').click()
      await page.getByText('Разом ' + (count === 100 ? '99,98' : count) + ' ₴', { exact:true }).waitFor()
      await button(page, 'Скасувати').click()
      if (count === 100) {
        await button(page, 'Вже пораховані · 1').click()
        await page.getByRole('dialog').getByText('Item 1', { exact:true }).waitFor()
        await page.keyboard.press('Escape')
        await button(page, 'Видалити витрату: Item 100').click()
        await button(page, 'Підтвердити видалення').click()
        await pending.nth(98).waitFor({ state:'detached' })
        expect(await pending.count() === 98, 'Author can still delete a pending item after edit exhaustion')
      }
    }
    return { legacy: true, unassignedClosedRoom: true, sealedValue:true, independentContexts: true }
  } finally { await Promise.all(contexts.map(context => context.close())) }
}
