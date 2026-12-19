// Run with a fresh local beta Worker and disposable D1.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner
async (page, financeHeaders) => {
  const base = new globalThis.URL(page.url()).origin
  const assert = (value, why) => { if (!value) throw new Error(why) }
  assert(new globalThis.URL(base).hostname === '127.0.0.1', 'Use a dedicated local Worker')
  const browser = page.context().browser()
  const [owner, other, newcomer] = await Promise.all([browser.newContext(), browser.newContext(), browser.newContext()])
  const send = async (context, path, options = {}) => context.request.fetch(base + path, {
    ...options, headers: { ...await financeHeaders(context, base, path, options.method), ...options.headers },
  })
  const create = (context, name = 'Туса') => send(context, '/api/rooms', {
    method: 'POST', data: { name, displayName: 'Організатор' },
  })
  const allowance = async (context) => {
    const response = await send(context, '/api/rooms/allowance')
    assert(response.ok(), 'Could not read the personal allowance')
    return response.json()
  }
  const expectBlocked = async (response, resetAt) => {
    assert(response.status() === 429 && (await response.json()).error.code === 'room_day_used', 'Expected the personal daily creation error')
    assert(Date.parse(response.headers()['retry-after']) === resetAt * 1000, 'Retry date disagrees with the allowance reset')
  }
  const remove = async (context, id) => {
    const response = await send(context, '/api/rooms/' + id + '/delete', { method: 'POST' })
    assert(response.ok(), 'Could not delete the room')
  }
  try {
    const sessions = await Promise.all([owner, other].map(context => send(context, '/api/session', { method: 'POST' })))
    assert(sessions.every(response => response.status() === 201), 'Both independent sessions must start')
    const initial = await allowance(owner)
    const initialShared = (await (await send(owner, '/api/rooms/availability')).json()).remaining
    assert(initialShared >= 2, 'The fixture needs two shared creation slots')
    assert(initial.remaining === 1 && initial.resetAt === null, 'Expected one available creation without a cooldown')
    assert((await create(owner, '')).status() === 400, 'Invalid room creation must fail')
    assert((await allowance(owner)).remaining === 1, 'Invalid request spent allowance')
    const creates = await Promise.all([create(owner), create(owner)])
    const accepted = creates.find(response => response.status() === 201)
    assert(creates.filter(response => response.status() === 201).length === 1, 'Concurrent creation must commit exactly once')
    const { room } = await accepted.json()
    const expiresAt = room.createdAt + 86400
    await expectBlocked(creates.find(response => response !== accepted), expiresAt)
    const usedAllowance = await allowance(owner)
    assert(usedAllowance.remaining === 0 && usedAllowance.resetAt === expiresAt, 'The allowance must end at the original room expiry')

    const tab = await owner.newPage()
    await tab.goto(base)
    const landing = tab.getByRole('region', { name: 'Вхід до кімнати' })
    const rooms = tab.getByRole('region', { name: 'Мої кімнати' })
    const open = rooms.getByRole('link', { name: 'Увійти до кімнати: Туса', exact: true })
    await open.waitFor({ timeout: 8000 })
    assert(await landing.getByRole('link').count() === 0, 'A duplicate room action is visible beside the join form')
    assert(await landing.getByText('або', { exact: true }).count() === 0, 'The divider remains without a create action')
    await open.click()
    await tab.waitForURL(base + '/rooms/' + room.id)
    const expiry = tab.getByRole('button', { name: 'Час дії кімнати' })
    await expiry.hover()
    const expiryTime = tab.getByRole('tooltip').filter({ hasText: 'Кімната доступна до' }).locator('time')
    assert(Date.parse(await expiryTime.getAttribute('datetime')) === expiresAt * 1000, 'Room expiry must match the original deadline')
    await tab.keyboard.press('Escape')
    await expiryTime.waitFor({ state: 'hidden' })

    await remove(owner, room.id)
    await expectBlocked(await create(owner, 'Заміна порожньої'), expiresAt)
    assert((await allowance(owner)).remaining === 0, 'Deleting an empty room refunded its allowance')
    await tab.goto(base)
    const personalBlocked = landing.getByRole('button', { name: 'Твій ліміт вичерпано', exact: true })
    assert(await personalBlocked.isDisabled(), 'The blocked create button must name the personal limit')
    const limits = tab.getByRole('button', { name: /Ліміти створення/ })
    const help = tab.getByRole('dialog', { name: /Ліміти створення/ })
    await limits.waitFor()
    await tab.setViewportSize({ width: 320, height: 720 })
    const card = tab.locator('.creation-limit-row')
    assert((await card.boundingBox()).y + (await card.boundingBox()).height <= (await landing.boundingBox()).y, 'Limits should appear above the entry panel')
    const personalClock = tab.getByRole('button', { name: 'Коли оновиться твій ліміт' })
    const personalChip = card.locator('.expense-limit-chip').filter({has: personalClock})
    await personalClock.waitFor()
    assert(await personalChip.locator('svg').count() === 1 && await personalChip.locator('small').count() === 0, 'Expected only the clock for the exhausted personal limit')
    await personalClock.click()
    const reset = tab.getByRole('tooltip').filter({ hasText: /^Твій ліміт · Ліміт оновиться/ }).locator('time')
    assert(Date.parse(await reset.getAttribute('datetime')) === expiresAt * 1000, 'Personal countdown shows the wrong reset')
    assert(await help.count() === 0, 'Opening the reset hint opened the rules')
    await tab.keyboard.press('Escape')
    await reset.waitFor({ state: 'hidden' })
    await limits.focus()
    await tab.keyboard.press('Enter')
    await help.getByRole('term').filter({hasText:'Твій ліміт'}).getByText('Вільно 0 із 1').waitFor()
    await help.getByRole('term').filter({hasText:'Нових кімнат сьогодні'}).getByText('Вільно '+(initialShared-1)+' із 5').waitFor()
    assert(Date.parse(await help.locator('time').getAttribute('datetime')) === expiresAt*1000, 'Wrong reset in dialog')
    await tab.keyboard.press('Escape')
    await help.waitFor({ state: 'hidden' })
    assert(await landing.getByRole('button', { name: 'Приєднатися до кімнати', exact: true }).isEnabled(), 'Join must remain available')

    await tab.route(base + '/api/rooms/allowance', route => route.fulfill({ status: 503 }), { times: 1 })
    await tab.reload()
    await limits.click()
    const retry = help.getByRole('button', { name: 'Перевірити мій ліміт ще раз' })
    await retry.click()
    await help.getByRole('term').filter({ hasText: 'Твій ліміт' }).getByText('Вільно 0 із 1').waitFor()
    assert(await retry.count() === 0, 'Successful allowance retry must clear the error')
    await tab.keyboard.press('Escape')
    await help.waitFor({ state: 'hidden' })
    assert(await personalBlocked.isDisabled(), 'Allowance retry must restore the personal block')

    const second = await create(other, 'Використана кімната')
    assert(second.status() === 201, 'The other profile must have its own allowance')
    const used = await second.json()
    const expense = await send(other, '/api/rooms/' + used.room.id + '/expenses', { method: 'POST', data: {
      description: 'Кава', amount: 5000, payerId: used.room.participantId, consumerIds: [used.room.participantId],
    } })
    assert(expense.status() === 201, 'Existing room activity must work after the allowance is spent')
    const { expense: saved } = await expense.json()
    const settlement = await send(other, '/api/rooms/' + used.room.id + '/settlements', { method: 'POST', data: {
      selection: [{ expenseId: saved.id, expectedRevision: saved.revision }], confirmed: true,
    } })
    assert(settlement.status() === 201, 'Could not finalize the expense before deletion')
    await expectBlocked(await create(other, 'Заміна до видалення'), used.room.createdAt + 86400)
    await remove(other, used.room.id)
    await expectBlocked(await create(other, 'Заміна видаленої'), used.room.createdAt + 86400)
    const shared = await (await send(owner, '/api/rooms/availability')).json()
    assert(shared.remaining === initialShared - 2, 'Only the two committed creations should spend shared availability')
    for (let i=0;i<shared.remaining;i++) {
      const visitor = await browser.newContext()
      try {
        await send(visitor,'/api/session',{method:'POST'})
        assert((await create(visitor)).status()===201,'Could not fill shared allowance')
      } finally { await visitor.close() }
    }
    await tab.reload()
    const sharedClock = card.getByRole('button', { name: 'Коли оновиться ліміт для всіх' })
    await Promise.all([personalClock.waitFor(), sharedClock.waitFor()])
    assert(await card.locator('.expense-limit-chip svg').count() === 2 && await card.locator('small').count() === 0, 'Expected only two clocks when both limits are exhausted')
    assert(await personalBlocked.isDisabled(), 'The personal limit takes priority when both limits are exhausted')
    await limits.click()
    await help.getByRole('term').filter({hasText:'Нових кімнат сьогодні'}).getByText('Вільно 0 із 5').waitFor()
    await help.getByText(/Спільний ліміт створення кімнат для всіх організаторів.*00:00 UTC.*в часовому поясі твого пристрою/).waitFor()
    const times = help.locator('.creation-limit-reset').filter({ hasText: /^Ліміт оновиться/ }).locator('time')
    assert(await times.count() === 2, 'Both limits must use the same reset label')
    assert(Date.parse(await times.nth(0).getAttribute('datetime')) === expiresAt*1000, 'Wrong rolling reset')
    assert(Date.parse(await times.nth(1).getAttribute('datetime')) === shared.resetAt*1000, 'Wrong UTC reset')
    const newcomerTab = await newcomer.newPage()
    await newcomerTab.setViewportSize({ width: 320, height: 720 })
    await newcomerTab.goto(base)
    const sharedBlocked = newcomerTab.getByRole('button', { name: 'Спільний ліміт вичерпано', exact: true })
    assert(await sharedBlocked.isDisabled(), 'The blocked create button must name the shared limit for a new visitor')
    assert(await newcomerTab.getByRole('button', { name: 'Приєднатися до кімнати', exact: true }).isEnabled(), 'Shared exhaustion must leave joining available')
    await newcomerTab.getByRole('button', { name: 'Коли оновиться ліміт для всіх' }).focus()
    await newcomerTab.getByRole('tooltip').filter({ hasText: /^Нових кімнат сьогодні · Ліміт оновиться/ }).waitFor()
    return 'PASS: concurrent creation, no refund on either deletion, independent profiles, shared accounting and landing states'
  } finally {
    await Promise.all([owner.close(), other.close(), newcomer.close()])
  }
}
