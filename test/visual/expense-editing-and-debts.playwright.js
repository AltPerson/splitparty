// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Invoked by the visual runner.
async (initial, financeHeaders, roomFixture) => {
  const { expenseRoom, newTab, close, check } = roomFixture(initial, financeHeaders)
  try {
    const balances = await newTab()
    await balances.goto(await expenseRoom(balances, { history: true }))
    for (const width of [320, 390, 1440]) {
      const viewport = { width, height: width === 1440 ? 940 : 844 }
      const page = await newTab(viewport)
      await page.goto(await expenseRoom(page, { single: true }))
      const market = page.locator('.expense-list > li').filter({ hasText: 'Продукти з ринку' })
      await market.waitFor()
      check(await market.locator('.expense-flow-senders > li').count() === 3, 'The three participants who owe the payer are listed')
      check(await market.locator('.expense-flow-own-share').count() === 0, 'Equal splits do not repeat the payer’s own amount')
      const editorButton = market.getByRole('button', { name: /^Редагувати витрату: Продукти з ринку/ })
      await editorButton.press('Enter')
      const editor = page.getByRole('dialog', { name: 'Редагувати витрату' })
      check(await editor.getByRole('textbox', { name: 'Сума' }).inputValue() === '850', 'Edit preloads the existing amount')
      await editor.getByRole('textbox', { name: 'Сума' }).fill('851,03')
      await editor.getByRole('button', { name: 'Додати до витрати' }).click()
      const picker = page.getByRole('dialog', { name: 'Хто ділить витрату?' })
      await picker.locator('label').filter({ hasText: 'Мая' }).click()
      await page.keyboard.press('Escape')
      await picker.waitFor({ state: 'hidden' })
      await editor.getByRole('button', { name: 'Зберегти зміни' }).click()
      await editor.waitFor({ state: 'hidden' })
      check(await market.getByText('3 людини · без платника', { exact: true }).isVisible(),
        'Editing the split updates whether it includes the payer')
      check(await page.getByRole('button', { name: 'Порахувати всі' }).isEnabled(), 'Editing cannot finalize')
      await market.locator('.expense-rounding-note').filter({ hasText: 'округлення покриває Мая' }).waitFor()
      await market.locator('.expense-flow-recipient .money').getByText('851,01 ₴', { exact: true }).waitFor()
      await balances.setViewportSize(viewport)
      await balances.bringToFront()
      await balances.getByRole('button', { name: 'Мої розрахунки' }).click()
      const sheet = balances.getByRole('dialog', { name: 'Мої розрахунки' })
      const outgoing = sheet.locator('.transfer-section-outgoing')
      const incoming = sheet.locator('.transfer-section-incoming')
      const total = (section) => section.locator('.transfer-total')
      check((await total(outgoing).innerText()).replace(/\s/g, '') === '750₴', 'Reports the full expense-derived amount')
      check((await total(incoming).innerText()).replace(/\s/g, '') === '180₴', 'Incoming totals stay independent')
      const group = outgoing.locator('.calculation-pair').filter({ hasText: 'Оля' })
      const outgoingToggle = outgoing.locator('summary').first()
      const incomingToggle = incoming.locator('summary').first()
      await sheet.locator('.calculation-pair').first().waitFor()
      await sheet.evaluate(async node => {
        await node.ownerDocument.fonts.ready
        await Promise.allSettled(node.getAnimations().map(animation => animation.finished))
      })
      await outgoingToggle.press('Enter')
      await group.waitFor({ state: 'hidden' })
      check(!await group.isVisible() && await total(outgoing).isVisible(), 'A collapsed section keeps its total visible')
      check(await incoming.locator('.calculation-pair').first().isVisible(), 'Directions collapse independently')
      await outgoingToggle.press('Enter')
      await group.waitFor()
      await incomingToggle.press('Space')
      await incoming.locator('.calculation-pair').first().waitFor({ state: 'hidden' })
      check(!await incoming.locator('.calculation-pair').first().isVisible() && await total(incoming).isVisible(), 'Incoming total persists when collapsed')
      check(await sheet.getByRole('checkbox').count() === 0, 'Calculations stay read-only')
      await group.locator('.personal-explanation > summary').press('Enter')
      await group.getByText('Будинок на вихідні', { exact: true }).waitFor()
      check(await group.evaluate((node) => node.scrollWidth <= node.clientWidth + 1), 'Pair details fit at ' + width)
      await balances.keyboard.press('Escape')
      await sheet.waitFor({ state: 'hidden' })
    }
    return { widths: [320, 390, 1440], calculations: 'read-only', keyboardDisclosures: true }
  } finally {
    await close()
  }
}
