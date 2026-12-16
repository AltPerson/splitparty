// Run with playwright-cli against the local room fixture.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes this expression.
async (page) => {
  const base = page.url().split('#')[0]
  const check = (ok, message) => { if (!ok) throw new Error(message) }
  const dimensions = [[320, 580], [375, 815], [390, 844], [768, 940], [1440, 940]]
  const results = []
  for (const [width, height] of dimensions) {
    await page.setViewportSize({ width, height })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto(base + '#expenses')
    await page.reload()
    await page.locator('html').evaluate(async (node) => { await node.ownerDocument.fonts.ready })
    const trigger = page.getByRole('button', { name: 'Мої розрахунки', exact: true })
    const actions = page.locator('.expense-group-action, .room-destinations')
    const actionBoxes = () => actions.evaluateAll((nodes) => nodes.map((node) => {
      const { top, bottom } = node.getBoundingClientRect()
      return [top, bottom]
    }))
    await trigger.waitFor()
    const beforeScroll = await actionBoxes()
    check(beforeScroll.length === 2 && beforeScroll.every(([top, bottom]) => top >= 0 && bottom <= height), 'Room actions fit before any scrolling')
    const pending = page.locator('.pending-expense-list')
    await pending.evaluate((node) => { node.scrollTop = node.scrollHeight })
    if (height === 580) check(await pending.evaluate((node) => node.scrollTop > 0), 'Pending cards scroll on a short screen')
    const afterScroll = await actionBoxes()
    check(afterScroll.every((box, index) => box.every((edge, side) => Math.abs(edge - beforeScroll[index][side]) <= 1)),
      `Pending scrolling does not move the room actions at ${width}×${height}`)
    await trigger.focus()
    const scroll = () => page.locator('html').evaluate((root) => root.ownerDocument.defaultView.scrollY)
    const initial = await scroll()
    const topbar = await page.locator('.topbar').boundingBox()
    await trigger.press('Enter')
    const sheet = page.getByRole('dialog', { name: 'Мої розрахунки' })
    await sheet.waitFor()
    const box = await sheet.boundingBox()
    const close = sheet.getByRole('button', { name: 'Закрити вікно' })
    check(box.width <= width && box.height <= height && box.y >= 0, 'Dialog is bounded by the viewport')
    check(width < 640 ? box.height > height * .85 : box.width >= 620, 'Responsive dialog has sufficient space')
    check(await sheet.evaluate((node) => node.ownerDocument.defaultView.getComputedStyle(node).animationName === 'none'), 'Reduced motion disables dialog animation')
    await sheet.locator('.personal-explanation > summary').first().press('Enter')
    const scroller = sheet.locator('.room-detail-content')
    await sheet.locator('.personal-explanation[open] .explanation-body').first().waitFor()
    const header = await close.boundingBox()
    await scroller.evaluate((node) => { node.scrollTop = node.scrollHeight })
    const afterHeader = await close.boundingBox()
    check(Math.abs(header.y - afterHeader.y) <= 1, 'Close button remains visible while details scroll')
    if (height === 580) check(await scroller.evaluate((node) => node.scrollTop > 0), 'Short viewport really scrolls independently')
    await page.keyboard.press('Escape')
    await sheet.waitFor({ state: 'hidden' })
    const after = await scroll()
    check(await trigger.evaluate((node) => node.ownerDocument.activeElement === node), 'Focus returns to calculations entry')
    check(Math.abs(initial - after) <= 1, 'Room scroll position is restored')
    check(await page.locator('.topbar').boundingBox().then((box) => Math.abs(box.x - topbar.x) <= 1), 'Horizontal room chrome stays stable')
    results.push({ width, height, before: initial, after, sheetWidth: box.width, sheetHeight: box.height })
  }
  await page.goto(base + '#settlements')
  const legacy = page.getByRole('dialog', { name: 'Мої розрахунки' })
  await legacy.waitFor()
  await page.keyboard.press('Escape')
  await legacy.waitFor({ state: 'hidden' })
  await page.waitForURL('**/#expenses')

  await page.setViewportSize({ width: 390, height: 580 })
  await page.goto(base + '#walkthrough/start')
  await page.getByRole('textbox', { name: 'Назва кімнати' }).fill('Довгий список')
  await page.getByRole('textbox', { name: 'Як тебе називати?' }).fill('Іра')
  await page.getByRole('button', { name: 'Створити кімнату' }).click()
  const add = page.getByRole('button', { name: 'Додати витрату' })
  const editor = page.getByRole('dialog', { name: 'Додати витрату' })
  const empty = page.locator('.expense-section .empty')
  const gap = (await add.boundingBox()).y - await empty.evaluate((node) => node.getBoundingClientRect().bottom)
  check(gap >= 0 && gap < 24, 'Actions directly follow the demo empty state')
  const checkActions = async () => {
    const actions = await page.locator('.expense-group-action').boundingBox()
    const destinations = await page.locator('.room-destinations').boundingBox()
    check(actions.y + actions.height <= destinations.y, 'History and balances stay below the expense buttons')
  }
  await checkActions()
  for (let index = 1; index <= 6; index++) {
    await add.click()
    await editor.getByRole('textbox', { name: 'Назва витрати' }).fill(`Покупка ${index}`)
    await editor.getByRole('textbox', { name: 'Сума' }).fill('100')
    await editor.getByRole('button', { name: 'Зберегти витрату' }).click()
    await editor.waitFor({ state: 'hidden' })
  }
  check(await add.evaluate((node) => node.getBoundingClientRect().bottom < 580), 'Long demo list keeps the Add button in view')
  await checkActions()
  const pending = page.locator('.pending-expense-list')
  await pending.focus()
  await pending.press('End')
  await page.waitForFunction((list) => list.scrollTop > 0 && list.scrollTop + list.clientHeight >= list.scrollHeight - 1, await pending.elementHandle())
  await page.locator('.notification').waitFor({ state: 'hidden' })
  await page.mouse.move(0, 0)
  await page.screenshot({ path: 'pending-scroll-390.png', animations: 'disabled' })
  await page.getByRole('button', { name: 'Вибрати всі' }).click()
  await page.getByRole('button', { name: 'Порахувати', exact: true }).click()
  await page.getByRole('button', { name: 'Підтвердити розрахунок' }).click()
  await page.getByRole('button', { name: 'Вже пораховані · 6' }).click()
  const history = page.getByRole('dialog', { name: 'Вже пораховані' })
  const historyClose = history.getByRole('button', { name: 'Закрити вікно' })
  const historyCloseBefore = await historyClose.boundingBox()
  const historyOffset = await history.locator('.room-detail-content').evaluate((node) => {
    node.scrollTop = node.scrollHeight
    return node.scrollTop
  })
  check(historyOffset > 0 && (await historyClose.boundingBox()).y === historyCloseBefore.y, 'Long history scrolls independently of its close button')
  await page.screenshot({ path: 'history-scroll-390.png', animations: 'disabled' })
  await historyClose.click()
  return { results, pendingScroll: true, historyScroll: true, stickyHeader: true, focusRestoration: true, legacyLink: true }
}
