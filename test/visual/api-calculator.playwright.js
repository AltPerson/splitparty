// Run against a built Worker with disposable local D1.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const origin = new globalThis.URL(page.url()).origin
  const check = (truth, message) => { if (!truth) throw new Error(message) }
  check(new globalThis.URL(origin).hostname === '127.0.0.1', 'Use a dedicated local Worker')
  const browser = page.context().browser()
  const owner = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' })
  const member = await browser.newContext({ viewport: { width: 320, height: 780 }, reducedMotion: 'reduce' })
  const api = async (context, path, status, method = 'GET', data) => {
    const response = await context.request.fetch(origin + path, {
      method, data, headers: { Origin: origin, 'X-SplitParty-Finance': 'expense-allocation-v4' },
    })
    check(response.status() === status, method + ' ' + path + ' ' + response.status() + ' ' + await response.text())
    return response.json()
  }
  const button = (tab, name) => tab.getByRole('button', { name, exact: true })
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
    await ownerTab.getByRole('button',{name:/^Порахувати всі/}).click()
    const confirm=ownerTab.getByRole('dialog',{name:'Порахувати всі витрати?'})
    await button(confirm,'Підтвердити розрахунок').click()
    await confirm.waitFor({state:'hidden'})
    await tab.getByRole('button',{name:'Вже пораховані · 2'}).waitFor()
    for (const [viewer, direction] of [[tab,'outgoing'], [ownerTab,'incoming']]) {
      await viewer.bringToFront()
      const response = viewer.waitForResponse((entry) => entry.request().method()==='GET' && combined(new globalThis.URL(entry.url())))
      await viewer.getByRole('button', { name: /^Мої розрахунки/ }).click()
      const {personal:snapshot} = await (await response).json()
      check(snapshot.hasFinalized && snapshot.pairs.length === 1, 'Both expenses contribute to the single final result')
      const dialog = viewer.getByRole('dialog', { name: 'Мої розрахунки' })
      await dialog.locator('.transfer-section-' + direction + ' .transfer-total').filter({ hasText: /^500\s*₴$/ }).waitFor()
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
    return { workerRequests }
  } finally {
    await Promise.all([owner.close(), member.close()])
  }
}
