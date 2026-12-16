// Run against a disposable dev or built preview Worker/D1.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders) => {
  const base = new globalThis.URL(page.url()).origin
  const contexts = []
  const check = (value, message) => { if (!value) throw new Error(message) }
  const role = (tab, kind, name) => tab.getByRole(kind, { name, exact: true })
  const button = (tab, name) => role(tab, 'button', name)
  const client = async (width) => {
    const context = await page.context().browser().newContext({ viewport: { width, height: 800 }, reducedMotion: 'reduce' })
    contexts.push(context)
    context.setDefaultTimeout(12_000)
    return context.newPage()
  }
  const api = async (tab, path, method = 'GET', data) =>
    tab.request.fetch(base + path, { method, data, headers: await financeHeaders(tab, base, path, method) })
  const json = async (tab, path, expected, method, data) => {
    const response = await api(tab, path, method, data)
    check(response.status() === expected, method + ' ' + path + ' returned ' + response.status())
    return response.json()
  }
  const dialog = (tab, title = 'Порахувати всі витрати?') => role(tab, 'dialog', title)
  const ack = (tab) => button(dialog(tab), 'Підтвердити розрахунок')
  const waitReady = (tab) => ack(tab).and(dialog(tab).locator('button:enabled')).waitFor()
  const selection = (...expenses) => expenses.map(({ id, revision }) => ({ expenseId: id, expectedRevision: revision }))
  const request = (...expenses) => ({ selection: selection(...expenses), confirmed: true })
  const status = (tab, copy) => tab.getByRole('status').filter({ hasText: copy }).waitFor()
  const alert = (tab, copy) => tab.getByRole('alert').filter({ hasText: copy }).waitFor()
  const close = async (tab, sheet) => {
    const id = await sheet.getAttribute('aria-labelledby')
    await sheet.locator('button[aria-label="Закрити вікно"]:enabled').first().waitFor()
    await tab.keyboard.press('Escape')
    await tab.locator('dialog[aria-labelledby="' + id + '"]').waitFor({ state: 'detached' })
  }
  const fail = () => async (route) => route.request().method() === 'GET' || route.request().url().endsWith('/preview')
    ? route.fulfill({ status: 503, json: { error: { code: 'test_unavailable' } } }) : route.fallback()
  try {
    const a = await client(1440)
    const b = await client(390)
    await json(a, '/api/session', 201, 'POST')
    await json(b, '/api/session', 201, 'POST')
    const { room, joinCode } = await json(a, '/api/rooms', 201, 'POST', { name: 'Перевірка розрахунків', displayName: 'Оля' })
    const { participantId } = await json(b, '/api/invitations/join', 201, 'POST', { code: joinCode, displayName: 'Данило' })
    const path = '/api/rooms/' + room.id
    const list = path + '/expenses'
    const rounds = path + '/settlements'
    const historyRead = url => url.pathname === list && url.searchParams.get('pairedHistory') === '1'
    const url = base + '/rooms/' + room.id
    const expenseFields = { amount: 101, payerId: room.participantId, consumerIds: [room.participantId, participantId] }
    const add = async (description, fields = expenseFields) => (await json(b, list, 201, 'POST', { ...fields, description })).expense
    const liveRounds = async () => (await json(b, rounds, 200)).rounds
    const changed = await add('Редагована')
    const deleted = await add('Видалена')
    const activeExpense = await add('Нова покупка')
    const edited = (await json(b, list + '/' + changed.id, 200, 'PATCH', {...expenseFields, description:'Оновлена', expectedRevision:1})).expense
    await json(b, list + '/' + deleted.id, 200, 'DELETE', {expectedRevision:1})
    for (const stale of [[changed,activeExpense],[edited,deleted,activeExpense],[edited]]) {
      check((await api(a,rounds,'POST',request(...stale))).status() === 409, 'Stale revisions, tombstones and partial room finals must be rejected')
    }
    check(!(await liveRounds()).length, 'Rejected submissions create no history')
    await a.routeWebSocket('**/live', () => {})
    await a.goto(url)
    await a.getByRole('button',{name:/^Порахувати всі/}).click()
    await waitReady(a)
    const unavailable = fail()
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    let writes = 0
    const drop = async (route) => {
      if (route.request().method() !== 'POST') return route.fallback()
      writes++
      const committed = await route.fetch()
      entered.resolve(committed.status())
      await release.promise
      await route.abort()
    }
    await a.route(historyRead, unavailable)
    await a.route(base + rounds, drop)
    try {
      await ack(a).click()
      check(await entered.promise === 201, 'Worker committed before response loss')
      await a.keyboard.press('Escape')
      check(await dialog(a).isVisible() && await button(dialog(a), 'Закрити вікно').isDisabled(), 'In-flight confirmation cannot be dismissed')
    } finally { release.resolve() }
    const recovery = dialog(a, 'Стан підрахунку')
    await alert(recovery, 'Не вдалося визначити результат')
    check(await button(recovery, 'Переглянув стан').count() === 0 && writes === 1, 'Failed reconciliation preserves block and sends no replay')
    await a.unroute(historyRead, unavailable)
    // Disconnect after history succeeds but before the immutable detail arrives.
    const detailRead = url => url.pathname.startsWith(rounds + '/') && !url.pathname.endsWith('/preview')
    const detailReceived = Promise.withResolvers()
    const releaseDetail = Promise.withResolvers()
    const finished = Promise.withResolvers()
    await a.route(detailRead, async route => {
      const response = await route.fetch()
      detailReceived.resolve(response.status())
      await releaseDetail.promise
      try { await route.fulfill({ response }) } finally { finished.resolve() }
    }, { times:1 })
    try {
      await button(recovery, 'Оновити стан').click()
      check(await detailReceived.promise === 200, 'The held round detail is a real successful response')
      await a.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('offline')))
      await recovery.getByRole('alert').filter({ hasText:'Не вдалося визначити результат' }).waitFor({ timeout:5000 })
      check(await button(recovery, 'Оновити стан').isEnabled(), 'A disconnected detail read releases the lock')
    } finally { releaseDetail.resolve() }
    await finished.promise
    await a.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('online')))
    check(await button(recovery, 'Оновити стан').isEnabled() && !await button(recovery, 'Переглянув стан').count(),
      'A late detail cannot replace the unresolved result in the open dialog')
    await close(a, recovery)
    await button(a, 'Перевірити стан підрахунку').click()
    check(!await button(recovery, 'Переглянув стан').count() && writes === 1, 'A late detail cannot acknowledge the attempt')
    const recoveryGets = []
    const recordRecovery = request => {
      const url = new globalThis.URL(request.url())
      if (request.method()==='GET' && url.pathname.startsWith(path+'/')) recoveryGets.push(url)
    }
    a.on('request',recordRecovery)
    await button(recovery, 'Оновити стан').click()
    await status(recovery, 'Усі вибрані витрати збережено разом')
    a.off('request',recordRecovery)
    check(recoveryGets.length===2 && historyRead(recoveryGets[0]) && recoveryGets[1].pathname.startsWith(rounds+'/'),
      'Successful ambiguous-commit review uses one coherent history and an immutable round detail')
    await close(a,recovery)
    await a.reload()
    await button(a,'Вже пораховані · 2').waitFor()
    check(writes === 1 && (await liveRounds()).length === 1,'Lost confirmation is reconciled without a repeated write')
    const raced = await Promise.all([api(a,rounds,'POST',request(edited,activeExpense)),api(a,rounds,'POST',request(edited,activeExpense))])
    check(raced.every(response => response.status() === 409) && (await liveRounds()).length === 1,'A sealed final cannot be duplicated')
  } finally { await Promise.all(contexts.map(context => context.close())) }
}
