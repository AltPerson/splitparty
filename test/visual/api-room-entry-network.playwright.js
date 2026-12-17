// Run against disposable local D1 with lost and delayed responses to real writes.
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
  async function checkLateSuccessAfterBack(tab) {
    const rooms = base + '/api/rooms'
    const name = 'Кімната після повернення'
    await tab.goto(base)
    await role(tab, 'link', 'Створити кімнату').click()
    await role(tab, 'textbox', 'Назва кімнати').fill(name)
    await role(tab, 'textbox', 'Як тебе називати?').fill('Мая')

    const release = Promise.withResolvers()
    let writes = 0
    await tab.route(rooms, async route => {
      if (route.request().method() !== 'POST') return route.continue()
      writes++
      const response = await route.fetch()
      await release.promise
      await route.fulfill({ response })
    })
    try {
      const [post] = await Promise.all([
        tab.waitForRequest(request => request.url() === rooms && request.method() === 'POST'),
        role(tab, 'button', 'Створити кімнату').click(),
      ])
      await tab.goBack()
      await role(tab, 'dialog', 'Створити кімнату').waitFor({ state: 'hidden' })
      const refreshed = ['', '/allowance', '/availability'].map(path =>
        tab.waitForRequest(request => request.url() === rooms + path && request.method() === 'GET'))
      release.resolve()

      const reads = await Promise.all(refreshed)
      const responses = await Promise.all(reads.map(request => request.response()))
      check((await post.response())?.status() === 201 && responses.every(response => response?.ok()),
        'A late creation refreshes rooms, personal allowance and shared availability')
      const guestId = post.headers()['x-expected-guest-id']
      const [membership, allowance] = reads
      check(guestId && [membership, allowance].every(request => request.headers()['x-expected-guest-id'] === guestId),
        'Both private reads belong to the guest who submitted')
      await role(tab, 'link', 'Увійти до кімнати: ' + name).waitFor()
      check(tab.url() === base + '/' && writes === 1, 'A late success neither redirects nor repeats the write')
    } finally { release.resolve() }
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
    await checkLateSuccessAfterBack(guest)
    return { createResponseLost: true, joinResponseLost: true, lateSuccess: true, mutationReplays: 0 }
  } finally {
    await Promise.all([ownerContext.close(), guestContext.close()])
  }
}
