// Run on built preview with a disposable, migrated local D1 database.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes this expression.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const context = await page.context().browser().newContext({ viewport: { width: 390, height: 844 }, reducedMotion: 'reduce', hasTouch: true })
  context.setDefaultTimeout(12_000)
  let roomPage = await context.newPage()
  let longContext
  const check = (ok, message) => { if (!ok) throw new Error(message) }
  const role = (type, name) => roomPage.getByRole(type, { name, exact: true })
  const button = (name) => role('button', name)
  const list = roomPage.locator('.pending-expense-list')
  let guest
  const post = async (path, status, data, actor = context) => {
    const reply = await actor.request.post(base + path, {
      data,
      headers: { Origin: base, 'X-SplitParty-Finance': 'expense-allocation-v4', ...(guest && { 'X-Expected-Guest-Id': guest }) },
    })
    check(reply.status() === status, path + ' returned ' + reply.status())
    return reply.json()
  }
  const geometry = () => roomPage.locator('.workspace-room').evaluate((main) => {
    const doc = main.ownerDocument
    const content = main.querySelector('.expense-group, .expense-section > .empty')
    const lower = main.querySelector('.expense-group-action, .room-destinations')
    const destinations = main.querySelector('.room-destinations')
    const list = main.querySelector('.pending-expense-list')
    const viewport = doc.documentElement
    return {
      gap: lower.getBoundingClientRect().top - content.getBoundingClientRect().bottom,
      actionsBottom: destinations.getBoundingClientRect().bottom,
      listHeight: list?.clientHeight ?? 0,
      internal: Boolean(list && list.scrollHeight > list.clientHeight + 1),
      pageScroll: viewport.scrollHeight > viewport.clientHeight + 1,
      horizontal: viewport.scrollWidth > viewport.clientWidth + 1 ||
        Boolean(list && list.scrollWidth > list.clientWidth + 1),
    }
  })
  try {
    guest = (await post('/api/session', 201)).guestId
    const { room } = await post('/api/rooms', 201, { name: 'Вихідні в Карпатах', displayName: 'Мая' })
    const path = '/rooms/' + room.id
    const addExpense = (description) => post('/api' + path + '/expenses', 201, {
      description, amount: 100000000, payerId: room.participantId, consumerIds: [room.participantId],
    })
    for (const [count, added] of [[0, 0], [1, 1], [2, 1], [16, 14]]) {
      for (let i = count - added; i < count; i++) {
        await addExpense(i === 14 ? 'Д'.repeat(160) : 'Спільна покупка ' + (i + 1))
      }
      await roomPage.goto(base + path)
      await button('Вже пораховані · 0').waitFor()
      await roomPage.locator('html').evaluate(async (node) => { await node.ownerDocument.fonts.ready })
      check(await list.locator('.expense-card').count() === count, 'Expected pending count ' + count)
      for (const [width, height] of [[390, count === 2 ? 1100 : 844], [1440, count === 2 ? 1100 : 900]]) {
        await roomPage.setViewportSize({ width, height })
        const g = await geometry()
        const label = count + ' expenses at ' + width
        check(g.gap >= -1 && g.gap <= 20 && !g.horizontal, label + ' should have normal spacing and fit horizontally: ' + JSON.stringify(g))
        check(g.actionsBottom < height && !g.pageScroll, label + ' leaves all actions in view: ' + JSON.stringify(g))
        check(g.internal === (count === 16), label + ' scrolls only when needed: ' + JSON.stringify(g))
        if (count !== 1) await roomPage.screenshot({ path: `hybrid-room-${count}-${width}.png` })
        if (count !== 16) continue
        await button('Додати витрату').focus()
        await list.getByRole('button', { name: /^Редагувати витрату:/ }).last().focus()
        const last = list.getByRole('button', { name: /^Редагувати витрату:/ }).last()
        check(await last.evaluate((node) => node.ownerDocument.activeElement === node) &&
          await list.evaluate((node) => node.scrollTop > 0), 'Keyboard focus scrolls the list internally at ' + width)
        check(Math.abs((await geometry()).actionsBottom - g.actionsBottom) <= 1, 'Keyboard scrolling keeps actions stationary')
        await list.evaluate((node) => { node.scrollTop = 0 })
      }
    }
    const calculate = roomPage.getByRole('button', { name: /^Порахувати всі/ })
    check(await calculate.isEnabled(), 'The organizer can calculate all pending expenses')
    for (const [width, height, scale] of [[844, 390, '100%'], [390, 844, '200%']]) {
      await roomPage.setViewportSize({ width, height })
      await roomPage.locator('html').evaluate((node, scale) => { node.style.fontSize = scale }, scale)
      const g = await geometry()
      check(g.pageScroll && !g.internal && !g.horizontal && g.gap >= -1 && g.listHeight > height,
        'Room uses safe page scrolling at ' + width + '×' + height + ' / ' + scale + ': ' + JSON.stringify(g))
      await button('Вже пораховані · 0').focus()
      await roomPage.keyboard.press('Tab')
      const calculations = button('Мої розрахунки')
      const box = await calculations.boundingBox()
      check(await calculations.evaluate((node) => node.ownerDocument.activeElement === node) &&
        box.y >= 0 && box.y + box.height <= height + 1, 'Keyboard can reach the lower actions at ' + scale + ': ' + JSON.stringify(box))
      check(await calculate.isEnabled(), 'The final calculation remains available after reflow')
    }
    await roomPage.locator('html').evaluate((node) => { node.style.fontSize = '' })
    await roomPage.setViewportSize({ width: 390, height: 844 })
    await button('Додати витрату').press('Enter')
    const editor = role('dialog', 'Додати витрату')
    await editor.waitFor()
    await roomPage.keyboard.press('Escape')
    await editor.waitFor({ state: 'hidden' })
    check(await button('Додати витрату').evaluate((node) => node.ownerDocument.activeElement === node), 'Editor restores focus')
    await calculate.click()
    await button('Підтвердити розрахунок').click()
    await button('Вже пораховані · 16').waitFor()
    check((await geometry()).gap <= 20, 'All-finalized state keeps content-following actions')
    check(!await button('Додати витрату').count(), 'The one final settlement removes write actions')
    await button('Видалити кімнату').click()
    const deletion = role('dialog', 'Видалити кімнату?')
    await deletion.getByRole('button', { name: 'Видалити кімнату', exact: true }).click()
    await deletion.getByText('Дані кімнати повністю видалено.').waitFor()
    const refused = await post('/api/rooms', 429, { name: 'Заміна того самого дня', displayName: 'Мая' })
    check(refused.error.code === 'room_day_used', 'A used organizer cannot create a same-day replacement')
    longContext = await page.context().browser().newContext({ viewport: { width: 320, height: 580 },
      reducedMotion: 'reduce', hasTouch: true })
    longContext.setDefaultTimeout(8000)
    roomPage = await longContext.newPage()
    guest = undefined
    guest = (await post('/api/session', 201, undefined, longContext)).guestId
    const longName = 'К'.repeat(80)
    const { room: longRoom } = await post('/api/rooms', 201, { name: longName, displayName: 'Мая' }, longContext)
    const longPath = '/api/rooms/' + longRoom.id
    const { expense } = await post(longPath + '/expenses', 201, {
      description: 'В'.repeat(160), amount: 100000000, payerId: longRoom.participantId, consumerIds: [longRoom.participantId],
    }, longContext)
    await roomPage.goto(base + '/rooms/' + longRoom.id)
    await role('heading', longName).waitFor()
    await button('Вже пораховані · 0').waitFor()
    const long = await geometry()
    check(long.listHeight > 48 && long.pageScroll && !long.internal && !long.horizontal && long.gap >= 0,
      'A wrapped room name uses page scrolling on a compact screen: ' + JSON.stringify(long))
    const warm = await longContext.newPage()
    await warm.goto(base + '/rooms/' + longRoom.id)
    await warm.getByRole('button', { name: 'Запросити друзів' }).waitFor()
    await warm.route(base + longPath + '/expenses?include=active*', route => route.fulfill({ status: 503 }))
    await post(longPath + '/settlements', 201, {
      confirmed: true, selection: [{ expenseId: expense.id, expectedRevision: expense.revision }],
    }, longContext)
    await warm.evaluate(() => {
      globalThis.dispatchEvent(new globalThis.Event('offline'))
      globalThis.dispatchEvent(new globalThis.Event('online'))
    })
    await warm.getByRole('heading', { name: 'Не вдалося завантажити витрати' }).waitFor()
    check(await warm.getByRole('button', { name: 'Запросити друзів' }).count() === 0,
      'A failed refresh cannot re-expose the old open-room invitation')
    await warm.close()
    await roomPage.reload()
    await button('Вже пораховані · 1').waitFor()
    for (const [width, height, scale, action] of [[320, 580, '100%', 'tap'], [320, 820, '100%', 'click'],
      [390, 844, '100%', 'tap'], [390, 844, '200%', 'click']]) {
      await roomPage.setViewportSize({ width, height })
      await roomPage.locator('html').evaluate((node, scale) => { node.style.fontSize = scale }, scale)
      await button('Вже пораховані · 1')[action]()
      const dialog = role('dialog', 'Вже пораховані')
      await dialog.waitFor()
      await roomPage.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
    }
    // A temporary finance outage may fall back to the roster on a cold document.
    await roomPage.route(base + longPath + '/expenses?include=active*', route => route.fulfill({ status: 503 }))
    await roomPage.reload()
    await role('heading', 'Не вдалося завантажити витрати').waitFor()
    check(await button('Запросити друзів').count() === 0 && await button('Додати людину').count() === 0,
      'A failed initial overview must not reopen general invitations or profile creation in a finalized room')
    await roomPage.locator('.room-badge').getByText('Пораховано', { exact: true }).waitFor()
    return { counts: [0, 1, 2, 16], viewports: [320, 390, 1440], fallback: ['landscape', '200%'],
      finalized: true, deleted: true, pointer: true, touch: true, sameDayRefusal: true }
  } finally {
    await Promise.all([context.close(), longContext?.close()])
  }
}
