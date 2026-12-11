// Run with playwright-cli against disposable local D1. The Worker commits real writes before the browser loses their responses.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const ownerContext = await browser.newContext()
  const guestContext = await browser.newContext()
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const role = (tab, kind, name) => tab.getByRole(kind, { name, exact: true })
  const loseWriteResponse = async (tab, path, attempts) => {
    await tab.route(base + path, async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      const committed = await route.fetch()
      attempts.push(committed.status())
      await route.abort()
    })
  }
  try {
    const owner = await ownerContext.newPage()
    const guest = await guestContext.newPage()
    const creates = []
    const joins = []
    await loseWriteResponse(owner, '/api/rooms', creates)
    await owner.goto(base)
    await role(owner, 'link', 'Створити кімнату').click()
    await role(owner, 'textbox', 'Назва кімнати').fill('Кімната після збою')
    await role(owner, 'textbox', 'Як тебе називати?').fill('Данило')
    await role(owner, 'button', 'Створити кімнату').click()
    const resume = 'Відкрити кімнату · Кімната після збою'
    await role(owner, 'link', resume).waitFor()
    check(creates.length === 1 && creates[0] === 201, 'The lost create response produced one room and no client replay')
    check(await role(owner, 'button', 'Створити кімнату').isDisabled(), 'Resolved ambiguous creation cannot be replayed')
    check(await role(owner, 'textbox', 'Назва кімнати').inputValue() === 'Кімната після збою', 'The creation draft is preserved')
    await role(owner, 'link', resume).click()
    await role(owner, 'heading', 'Кімната після збою').waitFor()
    await role(owner, 'button', 'Запросити друзів').click()
    const code = await owner.locator('.invite-code code').innerText()
    await loseWriteResponse(guest, '/api/invitations/join', joins)
    await guest.goto(base)
    await role(guest, 'textbox', 'Є код кімнати?').fill(code)
    await role(guest, 'button', 'Приєднатися до кімнати').click()
    const createProfile = role(guest, 'radio', 'Створити свій профіль')
    if (await createProfile.count()) await createProfile.check()
    await role(guest, 'textbox', 'Як тебе називати?').fill('Мая')
    await role(guest, 'button', 'Приєднатися').click()
    await role(guest, 'link', resume).waitFor()
    check(joins.length === 1 && joins[0] === 201, 'The lost join response produced one membership and no client replay')
    await role(guest, 'link', resume).click()
    await role(guest, 'heading', 'Кімната після збою').waitFor()
    check(new globalThis.URL(guest.url()).pathname === new globalThis.URL(owner.url()).pathname, 'Membership reconciliation opens the same real room')
    return { createResponseLost: true, joinResponseLost: true, mutationReplays: 0 }
  } finally {
    await Promise.all([ownerContext.close(), guestContext.close()])
  }
}
