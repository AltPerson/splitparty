// Run with playwright-cli against the local room fixture.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes this expression.
async (page) => {
  const base = page.url().split('#')[0]
  const check = (ok, message) => { if (!ok) throw new Error(message) }
  const widths = [320, 375, 390, 768, 1440]
  const luminance = (color) => color.match(/\d+/g).slice(0, 3).map(Number)
    .map((channel) => channel / 255)
    .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
    .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0)
  const contrast = (foreground, background) => {
    const [low, high] = [luminance(foreground), luminance(background)].sort((a, b) => a - b)
    return (high + 0.05) / (low + 0.05)
  }
  let ratios
  for (const width of widths) {
    await page.setViewportSize({ width, height: width === 1440 ? 940 : 844 })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.goto(base + '#expenses')
    await page.reload()
    check(await page.getByRole('navigation').count() === 0, 'Room has no tabs')
    const pending = page.getByRole('region', { name: 'Ще не пораховані' })
    const market = pending.locator('.expense-card').filter({ hasText: 'Продукти з ринку' })
    const purchaseIcons = (scope) => scope.locator('.item-icon.tone-sage svg path').evaluateAll((paths) => paths.map((path) => path.getAttribute('d')))
    const senderAlignment = (card) => card.locator('.expense-flow-senders')
      .evaluate((node) => node.ownerDocument.defaultView.getComputedStyle(node).justifyContent)
    const expectedAlignment = width < 640 ? 'start' : 'center'
    await market.waitFor()
    const [basket] = await purchaseIcons(market)
    check(basket && (await purchaseIcons(pending)).join('|') === [basket, basket, basket].join('|'), 'Every pending purchase uses the same icon')
    check(await senderAlignment(pending.locator('.expense-card').filter({ hasText: 'Квитки на потяг' })) === expectedAlignment,
      `A single sender uses the expected alignment at ${width}px`)
    const checkbox = market.getByRole('checkbox')
    const colors = () => market.evaluate((node) => {
      const style = node.ownerDocument.defaultView.getComputedStyle(node)
      return [style.backgroundColor, style.borderColor]
    })
    const before = await colors()
    const heading = await market.locator('.expense-card-heading').boundingBox()
    await page.mouse.click(heading.x + heading.width / 2, heading.y + heading.height / 2)
    check(await checkbox.isChecked(), 'The non-interactive card surface selects the expense')
    const after = await colors()
    check(after.every((value, index) => value !== before[index]), 'Selection changes both background and border')
    await checkbox.press('Space')
    check(!await checkbox.isChecked(), 'Space deselects')
    check(await market.evaluate((node) => node.ownerDocument.defaultView.getComputedStyle(node).outlineStyle === 'dashed'), 'Card has a distinct keyboard focus ring')
    const shares = await market.locator('.expense-flow-senders').boundingBox()
    await page.mouse.click(shares.x + 20, shares.y + 10)
    check(await checkbox.isChecked(), 'The share area also selects the card')
    const payer = market.locator('.expense-payer')
    check(await payer.textContent() === 'Оплатила Мая' && await market.getByText('Оплатила Мая', { exact: true }).count() === 1, 'Payer has one clear textual label')
    const chips = market.locator('.expense-flow-senders > li')
    const recipient = market.locator('.expense-flow-recipient')
    const other = chips.filter({ has: page.getByText('Данило', { exact: true }) })
    const fill = (locator) => locator.evaluate((node) => node.ownerDocument.defaultView.getComputedStyle(node).backgroundColor)
    const own = chips.filter({ has: page.getByText('Я', { exact: true }) })
    check(await fill(own) !== await fill(other), 'The viewer has a distinct fill among senders')
    check(await chips.count() === 3 && await chips.filter({ hasText: 'Мая' }).count() === 0,
      'Only the three people who owe Maya appear among the senders')
    check(await recipient.getByText('Мая', { exact: true }).isVisible(), 'Maya is identified separately as the recipient')
    const splitOverview = market.locator('.expense-split-overview')
    check(await fill(own) !== await fill(splitOverview), 'The viewer chip remains distinct from the split summary background')
    check(await splitOverview.getByText('По 212,50 ₴', { exact: true }).isVisible()
      && await splitOverview.getByText('4 людини · разом із платником', { exact: true }).isVisible(),
      'The people count and split method appear together above the diagram')
    check(await pending.getByText('4 людини · включно зі мною', { exact: true }).isVisible(),
      'The viewer is explicitly included when sharing their own expense')
    check(await splitOverview.evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
      `The split summary fits at ${width}px`)
    check(await splitOverview.locator('.expense-split svg').isVisible(), 'The people count has a people icon')
    check(await recipient.getByText('Отримує 637,50 ₴', { exact: true }).isVisible(), 'The amount received excludes the payer’s own share')
    const senderLabel = market.locator('.expense-flow-people > .expense-flow-label')
    check(await senderLabel.getByText('Переказують (3) по 212,50 ₴', { exact: true }).isVisible(), 'The sender label includes the count and common amount')
    check(await fill(recipient.locator('.expense-flow-recipient-name')) === await fill(payer), 'The recipient name uses the payer badge palette')
    check(await market.locator('.expense-transfer-flow').evaluate((node) => node.scrollWidth <= node.clientWidth + 1),
      `The transfer diagram fits at ${width}px`)
    const [peopleBox, arrowBox, recipientBox, recipientNameBox, flowBox] = await market.evaluate(async (node) => {
      await node.ownerDocument.fonts.ready
      return ['.expense-flow-people', '.expense-flow-direction', '.expense-flow-recipient',
        '.expense-flow-recipient-name', '.expense-transfer-flow'].map((selector) => node.querySelector(selector).getBoundingClientRect().toJSON())
    })
    check(peopleBox.right <= arrowBox.left && arrowBox.right <= recipientBox.left,
      `The arrow connects the names and recipient on one row at ${width}px`)
    check(Math.abs(recipientNameBox.x + recipientNameBox.width / 2 - recipientBox.x - recipientBox.width / 2) <= 1,
      `The recipient name is centered at ${width}px`)
    if (width === 1440) {
      check(arrowBox.width >= flowBox.width * .45, 'The arrow fills the remaining space after the compact sender and recipient groups')
    }
    if (width !== 320) {
      await page.getByRole('heading', { level: 1 }).click()
      await page.locator('html').evaluate((root) => root.ownerDocument.defaultView.scrollTo(0, 0))
      await page.screenshot({ path: `cool-room-${width}.png`, animations: 'disabled', fullPage: true })
    }
    const edit = market.getByRole('button', { name: 'Редагувати витрату: Продукти з ринку' })
    const target = await edit.boundingBox()
    check(target.height >= 44 && target.width >= 44, 'Edit has a separate touch target')
    check((await edit.locator('svg').boundingBox()).width === 18 && (await edit.textContent()).trim() === '', 'Edit shows the compact pencil icon')
    check(await edit.evaluate((node) => {
      const { backgroundColor, borderColor } = node.ownerDocument.defaultView.getComputedStyle(node)
      return backgroundColor === 'rgba(0, 0, 0, 0)' && borderColor === backgroundColor
    }), 'The pencil has no visible background or border at rest')
    const amount = await market.locator('.expense-amount').boundingBox()
    const payerBox = await payer.boundingBox()
    check(target.y + target.height <= amount.y && Math.abs(target.x + target.width - amount.x - amount.width) <= 1,
      'Edit sits directly above the right-aligned price')
    check(Math.abs(payerBox.y + payerBox.height / 2 - amount.y - amount.height / 2) <= 1,
      `Payer and total share a row at ${width}px`)
    await edit.click()
    const form = page.getByRole('dialog', { name: 'Редагувати витрату' })
    await form.waitFor()
    check((await form.locator('.split-preview').innerText()).includes(' · по '), 'Equal split summary is visible in the form')
    await page.keyboard.press('Escape')
    await form.waitFor({ state: 'hidden' })
    check(await checkbox.isChecked(), 'Editing preserves the card selection')
    for (const [label, expected] of [['Вибрати всі', true], ['Зняти всі', false]]) {
      await pending.getByRole('button', { name: label }).click()
      check(await pending.getByRole('checkbox', { checked: expected }).count() === 3, 'Bulk selection covers all pending cards')
    }
    const calculate = page.getByRole('button', { name: 'Порахувати', exact: true })
    check(await calculate.isDisabled(), 'Calculation is disabled for an empty selection')
    check(await page.locator('html').evaluate((node) => node.scrollWidth <= node.clientWidth + 1), 'Room fits horizontally')
    if (width === 390) {
      await checkbox.press('Space')
      const pair = (locator, property = 'color') => locator.evaluate((node, property) => {
        const style = node.ownerDocument.defaultView.getComputedStyle(node)
        return [style[property], style.backgroundColor]
      }, property)
      const [text, accent, border] = await Promise.all([pair(payer), pair(calculate), pair(market, 'borderColor')])
      ratios = { payerLine: contrast(...text), primaryAction: contrast(...accent), selectionBorder: contrast(...border) }
      check(ratios.payerLine >= 4.5 && ratios.primaryAction >= 4.5 && ratios.selectionBorder >= 3, 'Key text and selection cues meet AA contrast thresholds')
      const lunch = pending.getByRole('checkbox', { name: 'Вибрати для підрахунку: Обід у колибі' })
      await lunch.press('Space')
      await calculate.press('Enter')
      const preview = page.getByRole('dialog', { name: 'Порахувати витрати?' })
      await preview.getByText(/Разом 1\s570\s₴/).waitFor()
      check(await preview.locator('.confirm-items > li').count() === 2, 'Two selections contribute to the confirmation total')
      check((await purchaseIcons(preview)).join('|') === [basket, basket].join('|'), 'Confirmation uses the same purchase icon')
      const previewCards = preview.locator('.confirm-items > .expense-card')
      check(await previewCards.getByText('4 людини · включно зі мною', { exact: true }).isVisible(),
        'Confirmation makes the payer’s participation explicit')
      check(await previewCards.first().locator('.expense-flow-people').getByText('Переказують (3) по 212,50 ₴', { exact: true }).isVisible()
        && await previewCards.first().locator('.expense-flow-recipient').getByText('Отримує 637,50 ₴', { exact: true }).isVisible(),
        'Confirmation shows the reviewed transfer direction and exact total')
      check(await preview.getByRole('checkbox').count() === 0 && await preview.getByRole('button', { name: /^Редагувати/ }).count() === 0,
        'Confirmation cards are read-only')
      await page.keyboard.press('Escape')
      await preview.waitFor({ state: 'hidden' })
      check(await checkbox.isChecked() && await lunch.isChecked(), 'Dismissing confirmation preserves both selections')
    }
    await page.getByRole('button', { name: 'Вже пораховані · 2' }).click()
    const history = page.getByRole('dialog', { name: 'Вже пораховані' })
    check(await history.getByText('2 людини · без мене', { exact: true }).isVisible(),
      'History says when I paid and did not share the expense')
    check((await purchaseIcons(history)).join('|') === [basket, basket].join('|'), 'Finalized purchases use the same icon')
    const cabin = history.locator('.expense-card').filter({ has: page.getByRole('heading', { name: 'Будинок на вихідні' }) })
    const historyAmount = await cabin.locator('.expense-amount').boundingBox()
    const historyPayer = await cabin.locator('.expense-payer').boundingBox()
    check(historyAmount.x >= historyPayer.x + historyPayer.width
      && Math.abs(historyAmount.y + historyAmount.height / 2 - historyPayer.y - historyPayer.height / 2) <= 1,
    'Finalized price shares a row with the payer')
    check(await cabin.locator('.expense-flow-recipient').getByText('Отримує 2 250 ₴', { exact: true }).isVisible(),
      'Finalized cards show the original transfers before recorded payments')
    check(await cabin.getByRole('checkbox').count() === 0 && await cabin.getByRole('button', { name: /^Редагувати/ }).count() === 0,
      'Finalized cards have no edit or selection controls')
    check(await senderAlignment(history.locator('.expense-card').filter({ hasText: 'Кава в дорогу' })) === expectedAlignment,
      'Two senders use the viewport alignment')
    check(await senderAlignment(cabin) === expectedAlignment, 'Three senders use the viewport alignment')
    if (width === 390 || width === 1440) await page.screenshot({ path: `history-price-${width}.png`, animations: 'disabled' })
    await page.keyboard.press('Escape')
    await history.waitFor({ state: 'hidden' })
  }
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 844 })
    await page.goto(base + '#examples/expenses')
    const shopping = page.locator('.expense-card').filter({ hasText: 'Продукти для компанії' })
    const showMore = shopping.getByRole('button', { name: 'Ще 5 людей' })
    await shopping.locator('.expense-split-portion').getByText('По 250 ₴', { exact: true }).waitFor()
    const senders = shopping.locator('.expense-flow-senders > li')
    const geometry = () => shopping.locator('.expense-transfer-flow').evaluate(node => {
      const rect = selector => node.querySelector(selector).getBoundingClientRect()
      const flow = node.getBoundingClientRect()
      const first = rect('.expense-flow-senders > li')
      const arrow = rect('.expense-flow-direction')
      const recipient = rect('.expense-flow-recipient-name')
      const list = rect('.expense-flow-senders')
      const toggle = rect('.show-shares')
      return { firstY: first.top + first.height / 2 - flow.top,
        arrowY: arrow.top + arrow.height / 2 - flow.top, recipientY: recipient.top + recipient.height / 2 - flow.top,
        toggleGap: toggle.top - list.bottom, targetHeight: toggle.height, flowHeight: flow.height }
    })
    await showMore.waitFor()
    check(await senders.count() === 4, 'Ten-person example shows four names initially')
    const received = shopping.locator('.expense-flow-recipient').getByText('Отримує 2 250 ₴', { exact: true })
    const senderCount = shopping.getByText('Переказують (9) по 250 ₴', { exact: true })
    check(await senderCount.isVisible() && await received.isVisible(), 'Collapsed cards still count all nine transfers')
    await showMore.hover()
    check(await showMore.evaluate(node => {
      const style = node.ownerDocument.defaultView.getComputedStyle(node)
      return node.matches(':hover') && style.backgroundClip === 'padding-box' && parseFloat(style.borderBlockStartWidth) >= 3
        && parseFloat(style.borderBlockEndWidth) >= 3
    }), 'Hover is inset from the full touch target')
    await shopping.screenshot({ path: `expense-flow-ten-people-${width}.png`, animations: 'disabled' })
    const before = await geometry()
    await showMore.press('Enter')
    const panel = shopping.getByRole('dialog', { name: 'Учасники (9)', exact: true })
    check(await panel.count() === 1, 'The trigger opens a separate participants window')
    await panel.waitFor()
    const close = panel.getByRole('button', { name: 'Закрити список учасників' })
    await close.and(page.locator(':focus-visible')).waitFor()
    check(await panel.getByRole('listitem').count() === 9 && await senders.count() === 4,
      'The panel shows nine senders while the expense card keeps four')
    check(await panel.getByText('Кожен переказує 250 ₴', { exact: true }).count() === 1 &&
      await panel.getByRole('listitem').locator('.money').count() === 0, 'Equal transfers show the common amount once')
    const rows = await panel.getByRole('listitem').evaluateAll(items => {
      const rowCounts = new Map()
      for (const item of items) {
        const top = item.getBoundingClientRect().top
        rowCounts.set(top, (rowCounts.get(top) ?? 0) + 1)
      }
      return [...rowCounts.values()]
    })
    check(rows.join() === (width === 1440 ? '3,3,3' : '2,2,2,2,1'), 'Participants are arranged in a responsive grid')
    check(await panel.getByRole('list').evaluate(list => list.scrollHeight <= list.clientHeight + 1),
      'All nine names fit in the panel without scrolling')
    const after = await geometry()
    check(before.flowHeight === after.flowHeight && before.arrowY === after.arrowY, 'Opening the window leaves the expense layout in place')
    for (const state of [before, after]) {
      check(Math.abs(state.arrowY - state.firstY) <= 3 && Math.abs(state.arrowY - state.recipientY) <= 3,
        `Horizontal arrow aligns with the first sender row and recipient at ${width}px`)
      check(state.toggleGap >= 3 && state.targetHeight >= 44, 'Share toggle has breathing room and a 44 px hit area')
    }
    const popup = await panel.boundingBox()
    const flow = await shopping.locator('.expense-transfer-flow').boundingBox()
    check(popup.x >= 0 && popup.x + popup.width <= width && popup.y >= 0 && popup.y + popup.height <= 844,
      'The participants window stays inside the viewport')
    check(Math.abs(popup.width - flow.width) <= 1 && Math.abs(popup.x - flow.x) <= 1 && Math.abs(popup.y - flow.y) <= 1,
      'The window overlays the transfer block and matches its width')
    const title = await shopping.getByRole('heading', { name: 'Продукти для компанії', exact: true }).boundingBox()
    const total = await shopping.locator('.expense-amount').boundingBox()
    check(title.y + title.height < popup.y && total.y + total.height < popup.y, 'The title and expense total stay above the panel')
    check(await received.isVisible() && await senderCount.isVisible(), 'Opening the window keeps all sums and counts')
    await page.screenshot({ path: `expense-flow-participants-${width}.png`, animations: 'disabled' })
    await page.keyboard.press('Escape')
    await panel.waitFor({ state: 'hidden' })
    check(await senders.count() === 4 && await showMore.evaluate(el => el === el.ownerDocument.activeElement),
      'Escape closes the window and restores focus')
    await showMore.click()
    await panel.waitFor()
    await page.getByRole('heading', { level: 1 }).click()
    await panel.waitFor({ state: 'hidden' })
    await shopping.getByRole('button', { name: 'Редагувати витрату: Продукти для компанії' }).click()
    const editor = page.getByRole('dialog', { name: 'Редагувати витрату', exact: true })
    await editor.getByText('2 500 ₴ · 10 людей · по 250 ₴', { exact: true }).waitFor()
    await page.keyboard.press('Escape')
    await editor.waitFor({ state: 'hidden' })
  }
  return { widths, cardSurface: true, editTarget: true, payerMarker: true, focusAndBulk: true, ratios }
}
