// Seed a disposable database with prepareAllocationUpgrade before starting the Worker.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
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
    const finance = { Origin: base, 'X-SplitParty-Finance': 'expense-allocation-v4' }
    const write = async (tab, path, data, method = 'POST', status = 201, extra = {}) => {
      const response = await tab.request.fetch(base + path, { method, data, headers: { ...finance, ...extra } })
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
    await Promise.all([ada, ben].map(tab => tab.goto(base + '/rooms/' + id(102))))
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
    return { legacy: true, unassignedClosedRoom: true, sealedValue:true, independentContexts: true }
  } finally { await Promise.all(contexts.map(context => context.close())) }
}
