// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Invoked by the visual runner.
async (page, financeHeaders, roomFixture) => {
  const { base, newTab, api, role, check, createSession, close } = roomFixture(page, financeHeaders)
  try {
    const owner = await newTab()
    await createSession(owner)
    const created = await api(owner, '/api/rooms', 'POST', { name: 'Зустріч', displayName: 'Іра' })
    const { room, joinCode } = await created.json()
    const added = await api(owner, '/api/rooms/' + room.id + '/participants', 'POST', { displayName: 'Оля' })
    check(added.ok(), 'Offer an available profile')

    for (const width of [320, 390, 1440]) {
      const visitor = await newTab({ width, height: 844 })
      await visitor.goto(base)
      const code = role(visitor, 'textbox', 'Є код кімнати?')
      const submit = role(visitor, 'button', 'Приєднатися до кімнати')
      await code.fill(joinCode)
      check(await visitor.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth), 'Landing fits')
      const preview = base + '/api/invitations/preview'
      const held = Promise.withResolvers()
      await visitor.route(preview, async route => {
        await held.promise
        await route.fulfill({ status: 404, json: { error: { code: 'invitation_not_found' } } })
      }, { times: 1 })
      try {
        await Promise.all([visitor.waitForRequest(preview), code.press('Enter')])
        check(await submit.isDisabled() && await submit.getAttribute('aria-busy') === 'true', 'Pending preview locks submit')
      } finally {
        held.resolve()
      }
      await visitor.getByRole('alert').waitFor()
      check(await submit.isEnabled(), 'Rejected code permits retry')
      await code.fill(joinCode)
      await submit.press('Enter')
      const dialog = role(visitor, 'dialog', 'Приєднатися до кімнати')
      const profile = role(dialog, 'radio', 'Оля Вільний')
      await dialog.waitFor()
      check(await dialog.evaluate(node => node.matches(':modal') && node.contains(node.ownerDocument.activeElement)
        && node.scrollWidth <= node.clientWidth), 'Focus stays in the modal and the roster fits')
      const closer = role(dialog, 'button', 'Закрити вікно')
      check(await closer.evaluate(node => node.matches(':focus')), 'Initial keyboard focus is on Close')
      await closer.press('Tab')
      check(await profile.evaluate(node => node.matches(':focus')), 'Tab reaches the first action')
      await profile.press('Shift+Tab')
      check(await closer.evaluate(node => node.matches(':focus')), 'Shift+Tab returns to Close')
      await profile.check()
      const input = role(dialog, 'textbox', 'Як тебе називати?')
      check(!await input.count(), 'Claiming a profile hides the name field')
      await profile.press('ArrowDown')
      await input.waitFor()
      check(await role(dialog, 'radio', 'Створити свій профіль').isChecked() && !await profile.isChecked(), 'Exclusive keyboard selection')
      await visitor.goBack()
      await dialog.waitFor({ state: 'detached' })
      await role(visitor, 'heading', 'Спільні витрати з друзями').and(visitor.locator(':focus')).waitFor()
    }
  } finally {
    await close()
  }
}
