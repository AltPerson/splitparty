// Open the local preview, then run with playwright-cli run-code --filename=<this file>.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- The CLI invokes this function expression.
async (page) => {
  const base = page.url().split('#')[0]
  const role = (kind, name, root = page) => root.getByRole(kind, { name, exact: true })
  const check = (condition, message) => {
    if (condition) return
    const error = new Error(message)
    Error.captureStackTrace(error, check)
    throw error
  }
  const calls = []
  page.on('request', (request) => { if (request.url().startsWith(base + 'api/')) calls.push(request.url()) })
  await page.addInitScript(() => {
    Object.defineProperty(globalThis.navigator, 'clipboard', { value: {
      async writeText(value) {
        if (globalThis.denyDemoClipboard) throw new Error('Simulated clipboard denial')
        globalThis.demoClipboardText = value
      },
    } })
  })
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 844 })
    await page.goto(base + '#home')
    await page.reload()
    const landingHeading = role('heading', 'Спільні витрати з друзями')
    await landingHeading.waitFor()
    const fits = (locator) => locator.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)
    check(await fits(page.locator('html')), `Landing fits at ${width}px`)
    const input = role('textbox', 'Є код кімнати?')
    await input.press('Enter')
    await page.getByRole('alert').filter({ hasText: 'Введи код із 8 символів' }).waitFor()
    await input.fill('0000-0000')
    await input.press('Enter')
    const joinButton = role('button', 'Приєднатися до кімнати')
    check(await joinButton.isDisabled(), 'Loading must disable duplicate submissions')
    await page.getByRole('alert').filter({ hasText: 'Кімната недоступна' }).waitFor()
    check(await joinButton.isEnabled(), 'A rejected code can be retried')
    const createLink = role('link', 'Створити кімнату')
    await createLink.press('Enter')
    await role('link', '← На головну').press('Enter')
    await landingHeading.waitFor()
    check(await landingHeading.evaluate((node) => node === node.ownerDocument.activeElement), 'Back focuses landing heading')
    await createLink.press('Enter')
    await role('textbox', 'Назва кімнати').fill('Кімната за кодом')
    await role('textbox', 'Як тебе називати?').fill('Іра')
    await role('button', 'Створити кімнату').press('Enter')
    await role('button', 'Запросити друзів').click()
    const invite = role('dialog', 'Запросити друзів')
    const code = await invite.locator('.invite-code code').innerText()
    check(await fits(invite), `Invitation fits at ${width}px`)
    check(/^[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{4}-[0123456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$/.test(code), 'Invitation uses the grouped code')
    await role('button', 'Скопіювати код', invite).press('Enter')
    await invite.getByRole('status').filter({ hasText: 'Код скопійовано' }).waitFor()
    check(await page.evaluate(() => globalThis.demoClipboardText) === code, 'Clipboard must receive the displayed code')
    await role('button', 'Скопіювати посилання', invite).click()
    await invite.getByRole('status').filter({ hasText: 'Посилання скопійовано' }).waitFor()
    check(await page.evaluate(() => globalThis.demoClipboardText) === base + '#walkthrough/join', 'Clipboard must receive the room link')
    await page.evaluate(() => { globalThis.denyDemoClipboard = true })
    await role('button', 'Скопіювати код', invite).click()
    await invite.getByRole('status').filter({ hasText: 'Не вдалося скопіювати' }).waitFor()
    const joinsByLink = width === 1440
    if (joinsByLink) {
      await role('link', 'Відкрити демо-запрошення', invite).click()
    } else {
      await page.keyboard.press('Escape')
      await invite.waitFor({ state: 'hidden' })
      await role('link', 'SplitParty').press('Enter')
      await input.fill(` ${code.toLowerCase().replace('-', ' - ')} `)
      await input.press('Enter')
    }
    const joinHeading = role('heading', 'Приєднатися до кімнати')
    await joinHeading.waitFor()
    await page.getByText('Кімната за кодом', { exact: true }).waitFor()
    check(await joinHeading.evaluate((node) => node === node.ownerDocument.activeElement), 'Join focuses its heading')
    await role('radio', joinsByLink ? 'Мого імені немає' : 'Це я — Софія').press('Space')
    if (joinsByLink) await role('textbox', 'Як тебе називати?').fill('Мая')
    await role('button', 'Приєднатися').press('Enter')
    await role('heading', 'Кімната за кодом').waitFor()
    check((await page.locator('.room-identity').textContent()).includes(joinsByLink ? 'Мая' : 'Софія'), 'Joining uses the chosen identity')
    check(await fits(page.locator('html')), `Room fits at ${width}px`)
  }
  await page.clock.setFixedTime(new Date('2026-01-01T12:00:10Z'))
  await page.goto(base + '#home')
  await page.reload()
  const input = role('textbox', 'Є код кімнати?')
  await input.fill('0000-0000')
  for (let attempt = 0; attempt < 12; attempt++) {
    await input.press('Enter')
    await page.getByRole('alert').filter({ hasText: 'Кімната недоступна' }).waitFor()
  }
  await input.press('Enter')
  await page.getByRole('alert').filter({ hasText: 'Забагато спроб' }).waitFor()
  await page.clock.setFixedTime(new Date('2026-01-01T12:01:10Z'))
  await input.press('Enter')
  await page.getByRole('alert').filter({ hasText: 'Кімната недоступна' }).waitFor()
  check(calls.length === 0, 'Demo must make zero backend API requests')
  return 'Landing and invitations passed at 320, 390 and 1440 CSS pixels, including keyboard, clipboard and both same-tab join methods.'
}
