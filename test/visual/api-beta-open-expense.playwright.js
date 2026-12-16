// Run against a disposable local beta Worker with four available room creations.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner
async (page, financeHeaders) => {
  const origin = new globalThis.URL(page.url()).origin
  if (new globalThis.URL(origin).hostname !== '127.0.0.1') throw new Error('Use a disposable local Worker')
  const assert = (condition, message) => { if (!condition) throw new Error(message) }
  const browser = page.context().browser()
  for (const code of ['expense_limit_reached', 'beta_add_limit', 'beta_finalized', 'beta_edit_limit']) {
    const owner = await browser.newContext()
    const member = await browser.newContext({ reducedMotion: 'reduce' })
    // Exercise the original missed-notification / REST recovery path deterministically.
    await member.routeWebSocket('**/api/rooms/*/live', () => {})
    const request = async (context, path, method, data, intent = {}) => {
      const response = await context.request.fetch(origin + path, { method, data,
        headers: { ...await financeHeaders(context, origin, path, method), ...intent } })
      assert(response.ok(), method + ' ' + path + ' ' + await response.text())
      return response.json()
    }
    try {
      for (const context of [owner, member]) await request(context, '/api/session', 'POST')
      const created = await request(owner, '/api/rooms', 'POST', { name: code, displayName: 'Організатор' })
      const joined = await request(member, '/api/invitations/join', 'POST',
        { token: new globalThis.URL(created.invitationUrl).hash.slice(1), displayName: 'Учасник' })
      const room = '/api/rooms/' + created.room.id
      const expenses = room + '/expenses'
      const overviewUrl = url => url.origin === origin && url.pathname === expenses && url.searchParams.get('include') === 'active'
      const info = (await request(owner, room, 'GET')).room
      const intent = { 'X-Membership-Version': String(info.membershipVersion), 'X-Roster-Version': String(info.rosterVersion) }
      const add = async () => (await request(owner, expenses, 'POST', { description: 'Покупка', amount: 750,
        payerId: info.participantId, consumerIds: [info.participantId] }, intent)).expense
      const remove = item => request(owner, expenses + '/' + item.id, 'DELETE', { expectedRevision: item.revision }, intent)
      if (code === 'beta_edit_limit') {
        let item = await add()
        const fields = { description:'Чернетка учасника', amount:750, payerId:info.participantId, consumerIds:[joined.participantId] }
        await request(member,expenses,'POST',fields)
        const editOwner = async amount => {
          item = (await request(owner,expenses+'/'+item.id,'PATCH',{...fields,description:'Покупка',amount,expectedRevision:item.revision},intent)).expense
        }
        for (let i=0;i<99;i++) await editOwner(1000+i)
        const tab = await member.newPage()
        await tab.goto(origin+'/rooms/'+info.id)
        await tab.getByRole('button',{name:'Редагувати витрату: Чернетка учасника'}).click()
        const dialog = tab.getByRole('dialog',{name:'Редагувати витрату'})
        await dialog.getByText('Залишок редагувань: 1').waitFor()
        await dialog.getByLabel('Назва витрати').fill('Мої зміни')
        await editOwner(2500)
        let writes = 0
        tab.on('request', r => { if (['PATCH','DELETE','POST'].includes(r.method()) && r.url().startsWith(origin+expenses)) writes++ })
        await tab.route(overviewUrl, route => route.fulfill({status:503,json:{error:{code:'expense_operation_failed'}}}))
        const save = dialog.getByRole('button',{name:'Зберегти зміни'})
        await save.click()
        const retry = dialog.getByRole('button',{name:'Оновити дані кімнати'})
        await retry.waitFor()
        assert(await save.isDisabled(),'Edit refusal must block save before refresh')
        await tab.unroute(overviewUrl)
        await retry.click()
        await retry.waitFor({state:'hidden'})
        await dialog.getByText('Використано всі 100 редагувань.',{exact:false}).waitFor()
        assert(await save.isDisabled() && await dialog.getByLabel('Назва витрати').inputValue()==='Мої зміни','Lost edit draft or limit')
        await tab.keyboard.press('Escape')
        await dialog.waitFor({state:'hidden'})
        assert(await tab.getByRole('button',{name:'Додати витрату',exact:true}).isEnabled(),'Edit cap blocked add')
        assert(writes===1,'Automatic expense mutation after edit refusal')
        continue
      }
      const count = code === 'beta_add_limit' ? 59 : code === 'expense_limit_reached' ? 49 : 1
      let last
      for (let i = 0; i < count; i++) {
        last = await add()
        if (code === 'beta_add_limit' && i < 11) await remove(last)
      }

      const openDraft = async () => {
        const tab = await member.newPage()
        await tab.goto(origin + '/rooms/' + info.id)
        await tab.getByRole('button', { name: 'Додати витрату', exact: true }).click()
        const dialog = tab.getByRole('dialog', { name: 'Додати витрату' })
        await dialog.getByLabel('Назва витрати').fill('Моя чернетка')
        await dialog.getByLabel('Сума', { exact: true }).fill('17,50')
        const save = dialog.getByRole('button', { name: 'Зберегти витрату' })
        assert(await save.isEnabled(), 'Save should start enabled')
        const writes = []
        tab.on('request', req => { if (req.method() === 'POST' && req.url() === origin + expenses) writes.push(req) })
        return { tab, dialog, save, writes }
      }
      const stale = await openDraft()
      const fresh = await openDraft()
      if (code === 'beta_finalized') {
        await request(owner, room + '/settlements', 'POST',
          { confirmed: true, selection: [{ expenseId: last.id, expectedRevision: last.revision }] }, intent)
      } else last = await add()

      const message = { expense_limit_reached: 'Усі 50 місць', beta_add_limit: 'Використано всі 60', beta_finalized: 'Фінальний підрахунок уже збережено' }[code]
      if (code === 'expense_limit_reached') {
        await stale.tab.route(overviewUrl, route => route.fulfill({ status: 503, json: { error: { code: 'expense_operation_failed' } } }))
      }
      const refusal = stale.tab.waitForResponse(res => res.request().method() === 'POST' && res.url() === origin + expenses)
      await stale.save.click()
      const rejected = await refusal
      assert(rejected.status() === 409 && (await rejected.json()).error.code === code, 'Unexpected refusal')
      if (code === 'expense_limit_reached') {
        const retry = stale.dialog.getByRole('button', { name: 'Оновити дані кімнати' })
        await retry.waitFor()
        assert(await stale.save.isDisabled(), 'Failed overview read must keep Save disabled')
        await stale.tab.unroute(overviewUrl)
        await retry.click()
      }
      await stale.dialog.getByText(message, { exact: false }).waitFor()
      assert(await stale.save.isDisabled(), 'Save stayed enabled after ' + code)

      const wake = async () => {
        await member.setOffline(true)
        const read = fresh.tab.waitForResponse(res => overviewUrl(new globalThis.URL(res.url())) && res.ok())
        await member.setOffline(false)
        await read
      }
      await wake()
      await fresh.dialog.getByText(message, { exact: false }).waitFor()
      assert(await fresh.save.isDisabled(), 'Updated overview did not block ' + code)
      await fresh.dialog.locator('form').evaluate(form => form.requestSubmit())
      if (code !== 'beta_finalized') {
        await remove(last)
        await wake()
      }
      for (const draft of [fresh, stale]) {
        assert(await draft.dialog.getByLabel('Назва витрати').inputValue() === 'Моя чернетка', 'Lost description')
        assert(await draft.dialog.getByLabel('Сума', { exact: true }).inputValue() === '17,50', 'Lost amount')
        const groups = draft.dialog.locator('.party-group')
        assert((await groups.nth(0).innerText()).includes('Я'), 'Lost payer')
        const consumers = await groups.nth(1).innerText()
        assert(consumers.includes('Організатор') && consumers.includes('Я'), 'Lost consumers')
      }
      assert(stale.writes.length === 1 && fresh.writes.length === 0, 'Unexpected automatic or blocked POST')
      if (code === 'expense_limit_reached') {
        await fresh.save.and(fresh.dialog.locator('button:enabled')).waitFor()
        assert(await fresh.dialog.getByText(message, { exact: false }).count() === 0, 'Obsolete limit message remains')
        await fresh.save.click()
        await fresh.dialog.waitFor({ state: 'hidden' })
        const current = await request(owner, expenses + '?include=active', 'GET')
        assert(fresh.writes.length === 1, 'Expected one explicit POST')
        const saved = current.expenses.filter(e => e.description === 'Моя чернетка' && e.amount === 1750)
        assert(saved.length === 1 && saved[0].payerId === joined.participantId &&
          saved[0].consumerIds.length === 2 && saved[0].consumerIds.includes(info.participantId) &&
          saved[0].consumerIds.includes(joined.participantId), 'Expected one saved draft with original allocation')
      } else assert(await fresh.save.isDisabled(), 'Permanent limit was lifted')
    } finally {
      await Promise.all([member.close(), owner.close()])
    }
  }
  return 'PASS: four open-form limits, failed-read recovery, preserved drafts and explicit save after freeing a slot'
}
