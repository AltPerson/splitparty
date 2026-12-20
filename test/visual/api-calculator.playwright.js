// Run against a built Worker with disposable local D1.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders) => {
  const origin = new globalThis.URL(page.url()).origin
  function check(truth, message) {
    if (truth) return
    const error = new Error(message)
    Error.captureStackTrace(error, check)
    throw error
  }
  check(new globalThis.URL(origin).hostname === '127.0.0.1', 'Use a dedicated local Worker')
  const browser = page.context().browser()
  const owner = await browser.newContext({ locale: 'uk-UA', viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
  const member = await browser.newContext({ locale: 'uk-UA', viewport: { width: 320, height: 780 }, reducedMotion: 'reduce' })
  const api = async (context, path, status, method = 'GET', data) => {
    const response = await context.request.fetch(origin + path, {
      method, data, headers: await financeHeaders(context, origin, path, method),
    })
    check(response.status() === status, method + ' ' + path + ' ' + response.status() + ' ' + await response.text())
    return response.json()
  }
  const button = (tab, name) => tab.getByRole('button', { name, exact: true })

  async function settleAll(tab) {
    await tab.getByRole('button', { name: /^Порахувати всі/ }).click()
    const confirm = tab.getByRole('dialog', { name: 'Порахувати всі витрати?' })
    await button(confirm, 'Підтвердити розрахунок').click()
    await confirm.waitFor({ state: 'hidden' })
  }

  async function checkShares(dialog, expected) {
    const details = dialog.locator('.pair-explanation')
    await details.locator('summary').press('Enter')
    const rows = details.locator('.explanation-expense')
    await rows.first().waitFor()
    check(await rows.count() === expected.length, 'Only nonzero contributions appear in the explanation')
    for (const [description, payer, amount] of expected) {
      const row = rows.filter({ has: dialog.page().getByText(description, { exact: true }) })
      check(await row.getByText('Платник — ' + payer, { exact: true }).isVisible(), 'Wrong payer for ' + description)
      check(await row.locator('.explanation-share').getByText(amount, { exact: true }).isVisible(),
        'Wrong original share for ' + description)
    }
  }

  async function checkOffset(tab) {
    const { room } = await api(tab, '/api/rooms', 201, 'POST', { name: 'Взаємозалік', displayName: 'Іра' })
    const path = '/api/rooms/' + room.id
    const { id: peer } = await api(tab, path + '/participants', 201, 'POST', { displayName: 'Оля' })
    const me = room.participantId
    const buy = (description, amount, payerId, consumerIds) =>
      api(tab, path + '/expenses', 201, 'POST', { description, amount, payerId, consumerIds })
    // The payer covers the odd kopeck on each shared purchase.
    await buy('Піца', 30001, peer, [me, peer])
    await buy('Десерт', 2000, me, [peer])
    await buy('Одна копійка', 1, peer, [me, peer])
    // The ready event schedules a second room read. Finish that initial sync
    // before settling so it cannot replace the disclosure during keyboard input.
    const subscribed = tab.waitForResponse(response => {
      const url = new globalThis.URL(response.url())
      return url.pathname === path + '/expenses' && url.searchParams.has('since') && response.ok()
    })
    await tab.goto(origin + '/rooms/' + room.id)
    await (await subscribed).finished()
    await settleAll(tab)
    await button(tab, 'Мої розрахунки').click()
    const dialog = tab.getByRole('dialog', { name: 'Мої розрахунки' })
    await dialog.locator('.transfer-section-outgoing .transfer-total').filter({ hasText: /^130\s*₴$/ }).waitFor()
    await dialog.locator('.transfer-section-incoming .transfer-total').filter({ hasText: /^0\s*₴$/ }).waitFor()
    await checkShares(dialog, [['Піца', 'Оля', '150 ₴'], ['Десерт', 'Я', '20 ₴']])
  }

  try {
    await Promise.all([api(owner, '/api/session', 201, 'POST'), api(member, '/api/session', 201, 'POST')])
    const { room, joinCode } = await api(owner, '/api/rooms', 201, 'POST', { name: 'Розрахунок у Карпатах', displayName: 'Оля' })
    const path = '/api/rooms/' + room.id
    const ownerTab = await owner.newPage()
    await ownerTab.goto(origin + '/create')
    const creation = ownerTab.getByRole('dialog', { name: 'Створити кімнату' })
    await creation.getByRole('link', { name: /Відкрити кімнату/ }).waitFor()
    check(await button(creation, 'Створити кімнату').isDisabled(), 'The unused open room already occupies the owned slot')
    await creation.getByRole('link', { name: /Відкрити кімнату/ }).click()
    const joined = await api(member, '/api/invitations/join', 201, 'POST', { code: joinCode, displayName: 'Іра' })
    for (const [description, amount] of [['Квитки', 30000], ['Обід', 20000]]) {
      await api(owner, path + '/expenses', 201, 'POST', { description, amount, payerId: room.participantId, consumerIds: [joined.participantId] })
    }
    const tab = await member.newPage()
    const traffic = []
    const combined=url=>url.pathname===path+'/expenses' && url.searchParams.get('include')==='active' &&
      url.searchParams.get('personal')==='1'
    tab.on('request',request=>{
      const url=new globalThis.URL(request.url())
      traffic.push([request.method(),url.pathname,combined(url)])
    })
    await Promise.all([tab.goto(origin + '/rooms/' + room.id), ownerTab.goto(origin + '/rooms/' + room.id)])
    await tab.getByRole('button',{name:/Переглянути підрахунок/}).click()
    const preview=tab.getByRole('dialog',{name:'Попередній підрахунок'})
    await preview.getByRole('heading',{name:'Квитки'}).waitFor()
    check(await button(preview,'Підтвердити розрахунок').count()===0,'Member previews all expenses without a confirm action')
    await tab.keyboard.press('Escape')
    await settleAll(ownerTab)
    await tab.getByRole('button',{name:'Вже пораховані · 2'}).waitFor()
    for (const [viewer, direction] of [[tab,'outgoing'], [ownerTab,'incoming']]) {
      await viewer.bringToFront()
      const response = viewer.waitForResponse((entry) => entry.request().method()==='GET' && combined(new globalThis.URL(entry.url())))
      await viewer.getByRole('button', { name: /^Мої розрахунки/ }).click()
      const {personal:snapshot} = await (await response).json()
      check(snapshot.hasFinalized && snapshot.pairs.length === 1, 'Both expenses contribute to the single final result')
      const dialog = viewer.getByRole('dialog', { name: 'Мої розрахунки' })
      await dialog.locator('.transfer-section-' + direction + ' .transfer-total').filter({ hasText: /^500\s*₴$/ }).waitFor()
      const payer = viewer === tab ? 'Оля' : 'Я'
      await checkShares(dialog, [['Квитки', payer, '300 ₴'], ['Обід', payer, '200 ₴']])
      check(await dialog.getByRole('checkbox').count() === 0, 'A payment checkbox remained')
      check(await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth + 1), 'Calculation dialog overflow')
      await viewer.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
    }
    check(traffic.filter(([method,,personal])=>method==='GET' && personal).length===1,'First opening fetches one combined overview')
    check(!traffic.some(([,resource])=>resource===path+'/calculations'),'Active panel must not issue a separate calculation read')
    check(!traffic.some(([, path]) => /\/payments|payment-history/.test(path)), 'Retired payment API request')
    const workerRequests = traffic.filter(([, path]) => path.startsWith('/api/'))
    await button(ownerTab,'Видалити кімнату').click()
    const deletion=ownerTab.getByRole('dialog',{name:'Видалити кімнату?'})
    await button(deletion,'Видалити кімнату').click()
    await button(deletion,'Готово').click()
    await ownerTab.getByRole('button',{name:'Твій ліміт вичерпано'}).waitFor()
    await api(member, path + '/calculations', 404)
    await checkOffset(await member.newPage())
    return { workerRequests }
  } finally {
    await Promise.all([owner.close(), member.close()])
  }
}
