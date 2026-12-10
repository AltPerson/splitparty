// Measure the browser's invitation and leave reads on a disposable Worker.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes this scenario.
async page => {
  const start = new globalThis.URL(page.url())
  const base = start.origin
  if (start.hostname !== '127.0.0.1') throw new Error('Use a local Worker')
  const candidate = !start.searchParams.has('historical-baseline')
  const browser = page.context().browser()
  const contexts = []
  async function client() {
    const context = await browser.newContext({ extraHTTPHeaders: { 'X-Test-Capacity': '1' }, reducedMotion: 'reduce' })
    contexts.push(context)
    const tab = await context.newPage()
    await api(tab, '/api/session', 201, 'POST')
    return tab
  }
  async function api(tab, path, status, method = 'GET', data) {
    const res = await tab.request.fetch(base + path, { method, data, headers: { Origin: base, 'X-SplitParty-Finance': 'expense-allocation-v4' } })
    if (res.status() !== status) throw new Error(method + ' ' + path + ' returned ' + res.status())
    return res.json()
  }
  const rows = [], pending = []
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  try {
    const owner = await client(), member = await client()
    const created = await api(owner, '/api/rooms', 201, 'POST', { name: 'Спільна вечеря', displayName: 'Анна' })
    const root = '/api/rooms/' + created.room.id
    const join = await api(member, '/api/invitations/join', 201, 'POST', { code: created.joinCode, displayName: 'Оля' })
    const departing=await client()
    await api(departing,'/api/invitations/join',201,'POST',{code:created.joinCode,displayName:'Іван'})
    const { expense } = await api(owner, root + '/expenses', 201, 'POST',
      { description: 'Вечеря', amount: 1350, payerId: created.room.participantId, consumerIds: [join.participantId] })
    await api(owner, root + '/settlements', 201, 'POST', { confirmed: true, selection: [{ expenseId: expense.id, expectedRevision: 1 }] })
    let phase = 'landing'
    member.on('response', response => {
      const { pathname, search } = new globalThis.URL(response.url())
      if (!pathname.startsWith('/api/')) return
      const row = { phase, path: pathname.replace(root, 'room'), conditional: Boolean(search), status: response.status() }
      pending.push(response.allHeaders().then(headers => rows.push({ ...row, ...JSON.parse(headers['x-test-capacity'] ?? '{}') })))
    })
    await member.goto(base)
    await member.getByRole('link', { name: 'Увійти до кімнати: Спільна вечеря' }).waitFor()
    await member.getByRole('textbox', { name: 'Є код кімнати?' }).fill(created.joinCode)
    phase = 'invite'
    await member.getByRole('button', { name: 'Приєднатися до кімнати', exact: true }).click()
    await member.getByRole('button', { name: /Мої розрахунки/ }).waitFor()
    await Promise.all(pending)
    check(rows.filter(r => r.phase === 'invite' && r.path === '/api/rooms').length === (candidate ? 0 : 1),
      'An active member should reuse the preview result when supported')
    phase = 'calculation'
    await member.getByRole('button', { name: /Мої розрахунки/ }).click()
    const calculation = member.getByRole('dialog', { name: 'Мої розрахунки' })
    await calculation.getByText('Анна', { exact: true }).waitFor()
    await member.keyboard.press('Escape')
    await calculation.waitFor({ state: 'hidden' })
    const leaveButton = member.getByRole('button', { name: 'Вийти', exact: true })
    const leave = member.getByRole('dialog', { name: 'Вийти з кімнати?' })
    const endpoint = root + '/calculations'
    const observe = () => member.waitForResponse(res => new globalThis.URL(res.url()).pathname === endpoint)
    phase = 'leave-warm'
    const [warm] = await Promise.all([observe(), leaveButton.click()])
    const warmBody = await warm.json()
    check(candidate ? warmBody.pairs === null : warmBody.pairs[0]?.outgoing === 1350, 'Leave should reuse only verified financial data')
    await member.keyboard.press('Escape')
    await leave.waitFor({ state: 'hidden' })
    const {room: leaving}=await api(departing,root,200)
    await api(departing,root+'/membership',200,'POST',{action:'leave',actorVersion:leaving.membershipVersion,rosterVersion:leaving.rosterVersion})
    phase = 'leave-changed'
    const [changed] = await Promise.all([observe(), leaveButton.click()])
    check((await changed.json()).pairs?.[0]?.outgoing === 1350, 'Changed roster forces a full authorized response')
    await leave.waitFor()
    await member.keyboard.press('Escape')
    await leave.waitFor({ state: 'hidden' })
    if (candidate) {
      phase = 'old-worker'
      await member.route(base + '/api/invitations/preview', async route => {
        const response = await route.fetch()
        const data = await response.json()
        delete data.activeMember
        await route.fulfill({ response, json: data })
      })
      await member.goto(created.invitationUrl)
      await member.getByRole('button', { name: /Мої розрахунки/ }).waitFor()
      await member.unroute(base + '/api/invitations/preview')
      await Promise.all(pending)
      check(rows.some(r => r.phase === 'old-worker' && r.path === '/api/rooms'), 'Older Workers fall back to a fresh membership read')
    }
    await Promise.all(pending)
    return rows
  } finally {
    await Promise.all(contexts.map(context => context.close()))
  }
}
