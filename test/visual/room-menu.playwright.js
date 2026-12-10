// Open the frontend preview, then run with playwright-cli run-code --filename=<this file>.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- The CLI invokes this function expression.
async (page) => {
  const base = page.url().split('#')[0]
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const trigger = page.getByRole('button', { name: 'Меню кімнати', exact: true })
  const menu = page.getByRole('dialog', { name: 'Меню кімнати', exact: true })
  const participants = menu.getByRole('button', { name: 'Люди', exact: true })
  const closer = menu.getByRole('button', { name: 'Закрити вікно' })
  const waitForAnimation = (locator) => locator.evaluate((node) => Promise.all(node.getAnimations().map((animation) => animation.finished)))
  const focused = (locator) => locator.evaluate((node) => node.ownerDocument.activeElement === node)
  const waitForClose = async (dialog) => {
    await dialog.waitFor({ state: 'hidden' })
    await page.locator('header button[aria-expanded=false]').waitFor()
    check(await focused(trigger), 'Focus did not return to the menu button')
  }

  const results = []
  await page.goto(base + '#expenses')
  for (const width of [320, 375, 390, 1440]) {
    const height = width === 1440 ? 900 : 844
    await page.setViewportSize({ width, height })
    await page.reload()
    await trigger.waitFor()
    check(await page.locator('header button').count() === 1, `Expected a single header control at ${width}`)
    check(await trigger.count() === 1, `Expected a single menu trigger at ${width}`)
    await trigger.focus()
    await page.keyboard.press('Enter')
    await menu.waitFor()
    await waitForAnimation(menu)
    check(await menu.evaluate((node) => node.matches(':modal')), 'Room menu must be in the browser modal top layer')
    check(await focused(closer), 'Initial focus must be inside the menu')
    await page.keyboard.press('Tab')
    check(await focused(participants), 'Tab must move to the first action')
    await page.keyboard.press('Shift+Tab')
    check(await focused(closer), 'Shift+Tab must move back to the close control')

    const bounds = await menu.boundingBox()
    check(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= width + 1
      && bounds.y + bounds.height <= height + 1, `Menu overflows at ${width}`)
    if (width === 1440) {
      const anchor = await trigger.boundingBox()
      check(Math.abs(bounds.x + bounds.width - anchor.x - anchor.width) <= 1
        && bounds.y >= anchor.y + anchor.height, 'Desktop dialog must align under the header trigger')
    } else {
      check(Math.abs(bounds.y + bounds.height - height) <= 1, 'Mobile sheet must touch the bottom edge')
    }
    const reachable = await menu.getByRole('button').evaluateAll((buttons) => buttons.every((button) => {
      const rect = button.getBoundingClientRect()
      const top = button.ownerDocument.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
      return button.contains(top)
    }))
    check(reachable, `A menu action is behind content or clipped at ${width}`)
    check(await menu.getByRole('button').count() === 5, 'Organizer must see four room actions and the close control')
    check(await menu.getByRole('button', { name: 'Про кімнату' }).count() === 0, 'Redundant room details must be absent')
    await page.keyboard.press('Escape')
    await waitForClose(menu)

    await trigger.click()
    await menu.waitFor()
    await waitForAnimation(menu)
    if (width === 390 || width === 1440) {
      await page.screenshot({ path: width === 390 ? 'mobile-room-menu.png' : 'desktop-room-menu.png', animations: 'disabled' })
    }
    // Click the page backdrop, inside any reserved browser scrollbar gutter.
    await page.mouse.click(width / 4, 100)
    await waitForClose(menu)
    results.push(width)
  }

  const actions = [
    ['Люди', 'Люди', 'Організатор'],
    ['Запросити друзів', 'Запросити друзів', 'Скопіювати код'],
    ['Відновлення доступу', 'Відновити доступ', 'Створити посилання'],
    ['Видалити кімнату', 'Видалити кімнату?', 'Кімната, витрати й розрахунки зникнуть для всіх. Відновити їх неможливо.'],
  ]
  for (const [action, title, copy] of actions) {
    await trigger.click()
    await menu.getByRole('button', { name: action, exact: true }).click()
    const preview = page.getByRole('dialog', { name: title, exact: true })
    await preview.getByText(copy, { exact: true }).waitFor()
    if (action === 'Видалити кімнату') {
      check(await preview.getByRole('button', { name: action, exact: true }).isEnabled(), 'The organizer may delete a room with pending expenses')
    }
    await page.keyboard.press('Escape')
    await waitForClose(preview)
  }

  for (const hash of ['#receivable/expenses', '#closed/expenses', '#empty/expenses']) {
    await page.goto(base + hash)
    await trigger.click()
    const closeRoom = menu.getByRole('button', { name: 'Видалити кімнату', exact: true })
    if (hash === '#empty/expenses') {
      await closeRoom.click()
      const confirm = page.getByRole('dialog', { name: 'Видалити кімнату?', exact: true })
      await confirm.getByRole('button', { name: 'Видалити кімнату' }).click()
      await confirm.getByText('Це демо. Кімнату не видалено.').waitFor()
      await page.keyboard.press('Escape')
      await waitForClose(confirm)
    } else {
      check(await closeRoom.count() === 0, `Unexpected closure action for ${hash}`)
      if (hash === '#closed/expenses') {
        check(await menu.getByRole('button', { name: 'Запросити друзів' }).count() === 0, 'Closed rooms must not invite')
      }
      await page.keyboard.press('Escape')
      await waitForClose(menu)
    }
  }
  return { widths: results, reachableActions: true, keyboardAndFocus: true, demoPreviews: true }
}
