// Run against the beta preview Worker with disposable local D1.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by Playwright CLI
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  if (new globalThis.URL(base).hostname !== '127.0.0.1') throw new Error('Use a dedicated local Worker')
  const browser = page.context().browser()
  const owner = await browser.newContext({ reducedMotion: 'reduce' })
  const member = await browser.newContext({ reducedMotion: 'reduce' })
  const send = async (context, path, method = 'GET', data, intent = {}, expected = 200) => {
    const response = await context.request.fetch(base + path, { method, data, headers: {
      Origin: base, 'X-SplitParty-Finance': 'expense-allocation-v4', ...intent,
    } })
    const body = await response.json()
    if (response.status() !== expected) throw new Error(`${method} ${path}: expected ${expected}, got ${response.status()} ${JSON.stringify(body)}`)
    return body
  }
  const expect = (actual, expected) => {
    if (actual !== expected) throw new Error(`Expected ${expected}, got ${actual}`)
  }
  try {
    await send(owner, '/api/session', 'POST', undefined, {}, 201)
    await send(member, '/api/session', 'POST', undefined, {}, 201)
    const created = await send(owner, '/api/rooms', 'POST', { name: 'Права дій у беті', displayName: 'Організатор' }, {}, 201)
    const token = new globalThis.URL(created.invitationUrl).hash.slice(1)
    const joined = await send(member, '/api/invitations/join', 'POST', { token, displayName: 'Учасник' }, {}, 201)
    const room = '/api/rooms/' + created.room.id
    const pageUrl = base + '/rooms/' + created.room.id
    const expenses = room + '/expenses'
    const overview = (context) => send(context, expenses + '?include=active')
    const intent = async (context) => {
      const { details: { room } } = await overview(context)
      return { 'X-Membership-Version': String(room.membershipVersion), 'X-Roster-Version': String(room.rosterVersion) }
    }
    const ownerIntent = await intent(owner)
    const memberIntent = await intent(member)
    const input = { description: 'Квитки', amount: 1200, payerId: created.room.participantId,
      consumerIds: [created.room.participantId, joined.participantId] }
    const { expense: authored } = await send(member, expenses, 'POST', input, memberIntent, 201)
    const path = expenses + '/' + authored.id
    const edit = { ...input, amount: 1700, expectedRevision: authored.revision }
    // The organizer paid but another member authored the record.
    const editDenied = await send(owner, path, 'PATCH', edit, ownerIntent, 403)
    expect(editDenied.error.code, 'expense_creator_required')
    const noOpDenied = await send(owner, path, 'PATCH', { ...input, expectedRevision: authored.revision }, ownerIntent, 403)
    expect(noOpDenied.error.code, 'expense_creator_required')
    const deleteDenied = await send(owner, path, 'DELETE', { expectedRevision: authored.revision }, ownerIntent, 403)
    expect(deleteDenied.error.code, 'expense_creator_required')
    const { expense: unchanged } = await send(owner, path)
    expect(unchanged.amount, 1200)
    expect(unchanged.revision, authored.revision)
    const { expense: edited } = await send(member, path, 'PATCH', edit, memberIntent)
    expect(edited.amount, 1700)
    const { expense: extra } = await send(member, expenses, 'POST', { ...input, description: 'Чернетка' }, memberIntent, 201)
    const memberPage = await member.newPage()
    await memberPage.setViewportSize({width: 320, height: 720})
    await memberPage.goto(pageUrl)
    const limitsButton = memberPage.getByRole('button', {name: /Доступні ліміти/})
    const previewButton = memberPage.getByRole('button', {name: 'Переглянути підрахунок', exact: true})
    await previewButton.waitFor()
    for (const width of [320, 390, 1440]) {
      await memberPage.setViewportSize({width, height: 720})
      expect(await previewButton.innerText(), 'Переглянути підрахунок')
      expect(await previewButton.locator('.expense-action-count').count(), 0)
      const icon = await previewButton.locator('svg').boundingBox()
      const label = await previewButton.locator('.expense-action-label').boundingBox()
      const preview = await previewButton.boundingBox()
      const gap = label.x - (icon.x + icon.width)
      expect(gap >= 0 && gap < 10 && label.x + label.width <= preview.x + preview.width, true)
      const title = await limitsButton.getByText('Доступні ліміти', {exact: true}).boundingBox()
      const panel = await limitsButton.boundingBox()
      const chips = await limitsButton.locator('.expense-limit-summary').boundingBox()
      expect(Math.abs(title.x + title.width / 2 - (panel.x + panel.width / 2)) < 2, true)
      expect(chips.y > title.y + title.height, true)
    }
    await memberPage.setViewportSize({width: 320, height: 720})
    await limitsButton.getByText('48/50 місць для витрат', {exact: true}).waitFor()
    await limitsButton.getByText('58/60 додавань', {exact: true}).waitFor()
    await limitsButton.getByText('99/100 редагувань', {exact: true}).waitFor()
    await limitsButton.press('Enter')
    const limitsHelp = memberPage.getByRole('dialog', {name: 'Доступні ліміти', exact: true})
    await limitsHelp.waitFor()
    const checkAvailableLimits = async slots => {
      for (const [title, count] of [['Місця для витрат', slots + ' із 50'], ['Додавання', '58 із 60'], ['Редагування', '99 із 100']]) {
        const row = limitsHelp.getByRole('term').filter({ hasText: title })
        const badge = row.getByText('Вільно ' + count, { exact: true })
        await badge.waitFor()
        const labelBox = await row.getByText(title, { exact: true }).boundingBox()
        const badgeBox = await badge.boundingBox()
        expect(labelBox.x + labelBox.width <= badgeBox.x && badgeBox.x + badgeBox.width <= 320, true)
      }
    }
    await checkAvailableLimits(48)
    await memberPage.keyboard.press('Escape')
    await limitsHelp.waitFor({state:'hidden'})
    expect(await limitsButton.evaluate(node => node === node.ownerDocument.activeElement), true)
    const cdp = await member.newCDPSession(memberPage)
    try {
      await cdp.send('Emulation.setTouchEmulationEnabled', {enabled: true, maxTouchPoints: 1})
      const beginSwipe = async (title) => {
        const dialog = memberPage.getByRole('dialog', {name: title, exact: true})
        await dialog.waitFor()
        const box = await dialog.boundingBox()
        expect(Math.abs(box.y + box.height - 720) < 2, true)
        expect((await dialog.evaluate(node => node.ownerDocument.defaultView.getComputedStyle(node).borderTopLeftRadius)) !== '0px', true)
        const grip = await dialog.locator('.sheet-grip').boundingBox()
        const x = grip.x + grip.width / 2
        const y = grip.y + grip.height / 2
        const touch = (type, delta) => cdp.send('Input.dispatchTouchEvent', {
          type, touchPoints: delta === undefined ? [] : [{x, y: y + delta}],
        })
        await touch('touchStart', 0)
        return {dialog, touch, top: box.y}
      }
      await memberPage.getByRole('button', {name: 'Додати людину', exact: true}).click()
      const person = await beginSwipe('Додати людину')
      await person.touch('touchMove', 40)
      expect((await person.dialog.boundingBox()).y > person.top + 20, true)
      await person.touch('touchMove', 12)
      await person.touch('touchEnd')
      expect(Math.abs((await person.dialog.boundingBox()).y - person.top) < 2, true)
      await person.dialog.getByRole('button', {name: 'Закрити вікно'}).click()
      await person.dialog.waitFor({state: 'hidden'})
      await memberPage.getByRole('button', {name: 'Додати витрату', exact: true}).click()
      const editor = memberPage.getByRole('dialog', {name: 'Додати витрату', exact: true})
      await editor.waitFor()
      expect(await editor.getByText('SplitParty', {exact: true}).count(), 0)
      const background = await editor.evaluate(node => node.ownerDocument.defaultView.getComputedStyle(node).backgroundImage)
      const header = await editor.locator('.expense-sheet-intro').boundingBox()
      const form = await editor.locator('.expense-form').boundingBox()
      const close = await editor.getByRole('button', {name: 'Закрити вікно'}).boundingBox()
      const heading = await editor.getByRole('heading', {name: 'Додати витрату', exact: true}).boundingBox()
      expect(background, 'none')
      expect(form.y - (header.y + header.height) < 12, true)
      expect(close.x > heading.x && close.y < heading.y + heading.height && close.y + close.height > heading.y, true)
      const expenseForm = await beginSwipe('Додати витрату')
      await expenseForm.touch('touchMove', 50)
      await expenseForm.touch('touchMove', 145)
      await expenseForm.touch('touchEnd')
      await expenseForm.dialog.waitFor({state: 'hidden'})
    } finally {
      await cdp.send('Emulation.setTouchEmulationEnabled', {enabled: false})
      await cdp.detach()
    }
    const trash = memberPage.getByRole('button', {name: 'Видалити витрату: Чернетка', exact: true})
    const confirmDelete = memberPage.getByRole('dialog', {name: 'Видалити витрату?', exact: true})
    await trash.click()
    await confirmDelete.getByRole('button', {name: 'Скасувати'}).click()
    await confirmDelete.waitFor({state:'hidden'})
    expect((await send(member, expenses + '/' + extra.id)).expense.deletedAt, null)
    await trash.click()
    await confirmDelete.getByRole('button', {name: 'Підтвердити видалення'}).click()
    await confirmDelete.waitFor({state:'hidden'})
    await trash.waitFor({state:'detached'})
    await limitsButton.getByText('49/50 місць для витрат', {exact: true}).waitFor()
    await limitsButton.click()
    await checkAvailableLimits(49)
    await memberPage.keyboard.press('Escape')
    await limitsButton.getByText('58/60 додавань', {exact: true}).waitFor()
    await limitsButton.getByText('99/100 редагувань', {exact: true}).waitFor()
    if ((await send(member, expenses + '/' + extra.id)).expense.deletedAt === null) throw new Error('Author deletion did not commit')

    const selection = [{ expenseId: edited.id, expectedRevision: edited.revision }]
    const rounds = room + '/settlements'
    await send(member, rounds + '/preview', 'POST', { selection }, memberIntent)
    const denied = await send(member, rounds, 'POST', { selection, confirmed: true }, memberIntent, 403)
    expect(denied.error.code, 'settlement_organizer_required')
    expect((await send(owner, rounds)).rounds.length, 0)

    const ownerPage = await owner.newPage()
    await ownerPage.goto(pageUrl)
    await memberPage.getByRole('button', { name: 'Редагувати витрату: Квитки', exact: true }).waitFor()
    const card = ownerPage.getByRole('listitem').filter({ has: ownerPage.getByRole('heading', { name: 'Квитки', exact: true }) })
    await card.waitFor()
    expect(await card.getByRole('button', { name: /Переглянути|Деталі|Редагувати витрату|Видалити витрату/ }).count(), 0)
    const shares = card.getByRole('list', { name: 'Частки витрати' })
    expect(await shares.getByRole('listitem').count(), 2)
    await shares.getByText('Учасник', { exact: true }).waitFor()
    await shares.getByText('Я', { exact: true }).waitFor()

    await memberPage.getByRole('button', { name: 'Переглянути підрахунок', exact: true }).click()
    const preview = memberPage.getByRole('dialog', { name: 'Попередній підрахунок' })
    await preview.getByText('Підрахунок підтверджує організатор кімнати.', { exact: true }).waitFor()
    expect(await preview.getByRole('button', { name: 'Підтвердити розрахунок' }).count(), 0)

    await ownerPage.getByRole('button', { name: 'Порахувати всі', exact: true }).click()
    await ownerPage.getByRole('button', { name: 'Підтвердити розрахунок', exact: true }).click()
    await ownerPage.getByRole('heading', { name: 'Фінальний підрахунок збережено', exact: true }).waitFor()
    expect((await send(owner, rounds)).rounds.length, 1)
    return 'PASS: author-only edit/delete, shares on the read-only card, preview for members, organizer-only finalization'
  } finally {
    await owner.close()
    await member.close()
  }
}
