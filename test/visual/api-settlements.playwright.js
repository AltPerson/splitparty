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
  const api = async (tab, path, method = 'GET', data, headers = {}) =>
    tab.request.fetch(base + path, { method, data, headers: { ...await financeHeaders(tab, base, path, method), ...headers } })
  const json = async (tab, path, expected, method, data) => {
    const response = await api(tab, path, method, data)
    check(response.status() === expected, method + ' ' + path + ' returned ' + response.status())
    return response.json()
  }
  const confirmation = (tab) => role(tab, 'dialog', 'Порахувати всі витрати?')
  const confirmButton = (tab) => button(confirmation(tab), 'Підтвердити розрахунок')
  const enabled = (button, scope) => button.and(scope.locator('button:enabled')).waitFor()
  const selection = (...expenses) => expenses.map(({ id, revision }) => ({ expenseId: id, expectedRevision: revision }))
    .sort((a, b) => a.expenseId < b.expenseId ? -1 : 1)
  const close = async (tab, dialog) => {
    const id = await dialog.getAttribute('aria-labelledby')
    await tab.keyboard.press('Escape')
    await tab.locator('dialog[aria-labelledby="' + id + '"]').waitFor({ state: 'detached' })
  }
  try {
    const owner = await client(1440)
    const member = await client(320)
    const outsider = await client(390)
    const ownerGuest = await json(owner, '/api/session', 201, 'POST')
    await json(member, '/api/session', 201, 'POST')
    await json(outsider, '/api/session', 201, 'POST')
    const roomName = 'Вікенд для розрахунків'
    const { room, joinCode } = await json(owner, '/api/rooms', 201, 'POST', { name: roomName, displayName: 'Оля' })
    const { participantId } = await json(member, '/api/invitations/join', 201, 'POST', { code: joinCode, displayName: 'Данило' })
    const path = '/api/rooms/' + room.id
    const list = path + '/expenses'
    const rounds = path + '/settlements'
    const roomUrl = base + '/rooms/' + room.id
    const add = async (description, amount = 101) => (await json(owner, list, 201, 'POST', {
      description, amount, payerId: room.participantId, consumerIds: [room.participantId, participantId],
    })).expense
    const first = await add('Квитки')
    const second = await add('Обід', 309)
    const deleted = await add('Видалена витрата')
    await json(owner, list + '/' + deleted.id, 200, 'DELETE', { expectedRevision: deleted.revision })
    await Promise.all([owner.goto(roomUrl), member.goto(roomUrl)])
    await member.getByRole('button', {name:/Переглянути підрахунок/}).click()
    const memberPreview = role(member,'dialog','Попередній підрахунок')
    await role(memberPreview,'heading',second.description).waitFor()
    check(!await confirmButton(member).count() && !await memberPreview.getByRole('button',{name:'Підтвердити розрахунок'}).count(), 'Member can preview only')
    await close(member,memberPreview)
    const selected = selection(first, second)
    const previewUrl = base + rounds + '/preview'
    let releasePreview
    let markIntercepted
    const heldPreview = new Promise((resolve) => { releasePreview = resolve })
    const interceptedPreview = new Promise((resolve) => { markIntercepted = resolve })
    await owner.route(previewUrl, async (route) => {
      markIntercepted()
      await heldPreview
      await route.continue()
    })
    const previewResponse = owner.waitForResponse((response) => response.url() === previewUrl && response.request().method() === 'POST')
    const confirm = confirmButton(owner)
    const appearance = () => confirm.evaluate((node) => {
      const { x, y, width, height } = node.getBoundingClientRect()
      const { backgroundColor } = globalThis.getComputedStyle(node)
      return { x, y, width, height, backgroundColor }
    })
    let checkingAppearance
    try {
      await owner.getByRole('button', {name:/^Порахувати всі/}).press('Enter')
      await interceptedPreview
      await confirm.and(owner.locator('[aria-busy="true"]')).waitFor()
      check(await confirm.isDisabled(), 'Confirmation stays locked during the preview request')
      const checkingStyle = await confirm.evaluate((node) => ({ color: globalThis.getComputedStyle(node).color,
        spinner: globalThis.getComputedStyle(node, '::after').content, busy: node.getAttribute('aria-busy') }))
      check(checkingStyle.color === 'rgba(0, 0, 0, 0)' && checkingStyle.spinner !== 'none',
        'Confirmation shows a spinner in place of its label: ' + JSON.stringify(checkingStyle))
      checkingAppearance = await appearance()
    } finally {
      releasePreview()
    }
    const preview = await previewResponse
    const draft = await preview.json()
    check(preview.ok() && JSON.stringify(draft.selection) === JSON.stringify(selected), 'Preview contains the exact revisions')
    check(draft.balances.reduce((sum, item) => sum + item.balance, 0) === 0, 'Signed preview balances sum to zero')
    await enabled(confirmButton(owner), confirmation(owner))
    check(JSON.stringify(await appearance()) === JSON.stringify(checkingAppearance), 'Confirmation keeps its color and position when preview resolves')
    const dialog = confirmation(owner)
    check(await dialog.getByRole('checkbox').count() === 0 && await dialog.getByRole('button', { name: /Редагувати/ }).count() === 0,
      'Preview cards are read-only')
    check((await dialog.innerText()).includes('Разом 4,10'), 'Selected total keeps kopeck precision')
    await dialog.locator('.expense-rounding-note').first().waitFor()
    await owner.screenshot({ path: '05b4-confirmation-320.png', animations: 'disabled' })
    await close(owner, dialog)
    await owner.getByRole('button', {name:/^Порахувати всі/}).and(owner.locator(':focus')).waitFor()
    check((await json(owner, rounds, 200)).rounds.length === 0, 'Cancelled preview creates no round')

    await owner.getByRole('button', {name:/^Порахувати всі/}).press('Enter')
    await enabled(confirmButton(owner), dialog)
    let confirmations = 0
    await owner.route(base + rounds, async route => {
      if (route.request().method() !== 'POST') return route.fallback()
      confirmations++
      const response = await route.fetch()
      // Deliver the receipt while follow-up Query reads are paused.
      await owner.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('offline')))
      await route.fulfill({ response })
    })
    const finalResponse = owner.waitForResponse((response) => response.url() === base + rounds && response.request().method() === 'POST')
    await confirmButton(owner).click()
    const saved = await finalResponse
    const { round } = await saved.json()
    const sent = saved.request().postDataJSON()
    check(saved.status() === 201 && sent.confirmed === true &&
      JSON.stringify(selected) === JSON.stringify([...sent.selection].sort((a, b) => a.expenseId < b.expenseId ? -1 : 1)),
    'Finalization sends the same selection and explicit confirmation')
    const warning = owner.locator('.live-expense-destinations').getByText('Витрати пораховано, але не всі дані оновилися.')
    await warning.waitFor({ timeout:5000 })
    check(!await button(owner, 'Перевірити стан підрахунку').count(), 'A received 201 is definitive even when refresh fails')
    const refresh = button(owner, 'Оновити дані кімнати')
    await refresh.click()
    await refresh.and(owner.locator('button:enabled')).waitFor({ timeout:5000 })
    await owner.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('online')))
    await refresh.click()
    await warning.waitFor({ state:'hidden' })
    check(confirmations === 1, 'Refreshing a saved round must not replay confirmation')
    await button(owner, 'Вже пораховані · 2').waitFor()
    await dialog.waitFor({ state: 'hidden' })
    check(round.finalizedByParticipantId === room.participantId && round.sequence === 1, 'Regular room owner sealed the first round')
    const detail = await json(owner, rounds + '/' + round.id, 200)
    check(JSON.stringify(detail.selection) === JSON.stringify(selected) &&
      detail.expenses.every(({ id, revision, settlementRoundId }) => selected.some((item) => item.expenseId === id && item.expectedRevision === revision) &&
        settlementRoundId === round.id) && detail.audit.action === 'round_finalized', 'Sealed inputs, exact revisions and audit are persisted')
    for (const tab of [owner, member]) {
      await tab.reload()
      await button(tab, 'Вже пораховані · 2').click()
      const history = role(tab, 'dialog', 'Вже пораховані')
      await role(history, 'heading', first.description).waitFor()
      await role(history, 'heading', second.description).waitFor()
      check(!await role(history, 'heading', deleted.description).count(), 'History omits tombstones')
      check(!await history.getByRole('button', {name:/Редагувати|Видалити/}).count(), 'History is read-only')
    }
    check((await api(outsider, rounds + '/' + round.id)).status() === 404, 'Outsider cannot read sealed history')
    check((await api(member, rounds, 'GET', undefined, {'X-Expected-Guest-Id': ownerGuest.guestId})).status() === 409, 'Reads remain bound to viewer identity')
    check(JSON.stringify(await json(owner, rounds + '/' + round.id, 200)) === JSON.stringify(detail), 'Reopening history preserves immutable input')
  } finally { await Promise.all(contexts.map(context => context.close())) }
}
