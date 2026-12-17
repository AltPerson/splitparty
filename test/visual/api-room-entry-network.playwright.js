// Run against disposable local D1 with lost and delayed responses to real writes.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const ownerContext = await browser.newContext()
  const guestContext = await browser.newContext()
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const role = (tab, kind, name) => tab.getByRole(kind, { name, exact: true })
  const rooms = base + '/api/rooms'

  async function loseWriteResponse(route) {
    const committed = await route.fetch()
    check(committed.status() === 201, 'The Worker committed the write before the response was lost')
    await route.abort()
  }

  async function openDraft(tab, { name, displayName }) {
    await role(tab, 'link', 'Створити кімнату').click()
    const dialog = role(tab, 'dialog', 'Створити кімнату')
    const title = role(dialog, 'textbox', 'Назва кімнати')
    const participant = role(dialog, 'textbox', 'Як тебе називати?')
    await title.fill(name)
    await participant.fill(displayName)
    return { dialog, title, participant, submit: role(dialog, 'button', 'Створити кімнату') }
  }

  async function submitAndGoBack(tab, { name, pendingPost }) {
    const { dialog, submit } = await openDraft(tab, { name, displayName: 'Мая' })
    const [post] = await Promise.all([
      tab.waitForRequest(request => request.url() === pendingPost && request.method() === 'POST'),
      submit.click(),
    ])
    await tab.goBack()
    await dialog.waitFor({ state: 'hidden' })
    return post
  }

  async function checkBackDuringSessionCreation(tab) {
    const session = base + '/api/session'
    const release = Promise.withResolvers()
    let writes = 0
    await tab.route(session, async route => {
      if (route.request().method() === 'POST') await release.promise
      await route.continue()
    })
    const countWrites = request => {
      if (request.url() === rooms && request.method() === 'POST') writes++
    }
    tab.on('request', countWrites)
    try {
      await submitAndGoBack(tab, { name: 'Залишена форма', pendingPost: session })
      const refreshed = tab.waitForResponse(rooms)
      release.resolve()
      check((await refreshed).ok(), 'The landing page loads the new guest’s rooms')
      await role(tab, 'link', 'Створити кімнату').waitFor()
      check(writes === 0 && tab.url() === base + '/', 'Leaving during session creation cancels the room submission')
    } finally {
      release.resolve()
      tab.off('request', countWrites)
      await tab.unroute(session)
    }
  }

  async function checkPreflight(tab) {
    const { dialog, title, submit } = await openDraft(tab, { name: 'Чернетка', displayName: 'Мая' })
    let failRead = true
    let reads = 0
    let writes = 0
    await tab.route(rooms, route => {
      if (route.request().method() === 'POST') {
        writes++
        return route.abort()
      }
      reads++
      if (failRead) return route.fulfill({ status: 503, json: { error: { code: 'service_unavailable' } } })
      return route.continue()
    })
    await submit.click()
    await dialog.getByText('Сервіс поки недоступний. Спробуй ще раз.', { exact: true }).waitFor()
    check(reads === 2 && writes === 0 && await submit.isEnabled() && await title.inputValue() === 'Чернетка',
      'A failed preflight retries the read once and leaves the draft ready to submit')
    check(await role(dialog, 'button', 'Перевірити мої кімнати').count() === 0, 'No uncertain write to reconcile')

    const name = 'Відкрито в іншій вкладці'
    const created = await tab.request.post(rooms, { headers: { Origin: base }, data: { name, displayName: 'Мая' } })
    check(created.status() === 201, 'The same guest creates a room outside the form')
    failRead = false
    await submit.click()
    await role(dialog, 'link', 'Відкрити кімнату · ' + name).waitFor()
    check(reads === 3 && writes === 0 && await submit.isDisabled(), 'A fresh preflight finds the room and prevents a second creation')
  }

  async function checkLateSuccessAfterBack(tab) {
    const name = 'Кімната після повернення'
    await tab.goto(base)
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
      const post = await submitAndGoBack(tab, { name, pendingPost: rooms })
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
    await checkBackDuringSessionCreation(page)
    await checkPreflight(page)

    let creates = 0
    let readsAfterLoss = 0
    await owner.route(rooms, route => {
      if (route.request().method() === 'GET') {
        if (creates === 1) readsAfterLoss++
        return route.continue()
      }
      creates++
      return creates === 1 ? route.abort() : loseWriteResponse(route)
    })
    await owner.goto(base)
    const { title, participant, submit } = await openDraft(owner, { name: 'Кімната після збою', displayName: 'Данило' })
    await submit.click()
    await owner.getByText('Кімнати немає у твоєму списку. Можеш спробувати ще раз.', { exact: true }).waitFor()
    check(creates === 1 && readsAfterLoss === 1 && await submit.isEnabled(),
      'One empty read-back allows only explicit retry')
    check(await title.inputValue() === 'Кімната після збою' && await participant.inputValue() === 'Данило',
      'Losing the request before commit preserves both fields')

    await submit.click()
    const resume = 'Відкрити кімнату · Кімната після збою'
    await role(owner, 'link', resume).waitFor()
    check(creates === 2, 'Only the explicit retry issued another POST')
    check(await submit.isDisabled(), 'Resolved ambiguous creation cannot be replayed')
    check(await title.inputValue() === 'Кімната після збою', 'The creation draft is preserved')
    await role(owner, 'link', resume).click()
    await role(owner, 'heading', 'Кімната після збою').waitFor()
    await role(owner, 'button', 'Запросити друзів').click()
    const code = await owner.locator('.invite-code code').innerText()
    let joins = 0
    await guest.route(base + '/api/invitations/join', route => {
      if (route.request().method() !== 'POST') return route.continue()
      joins++
      return loseWriteResponse(route)
    })
    await guest.goto(base)
    await role(guest, 'textbox', 'Є код кімнати?').fill(code)
    await role(guest, 'button', 'Приєднатися до кімнати').click()
    const createProfile = role(guest, 'radio', 'Створити свій профіль')
    if (await createProfile.count()) await createProfile.check()
    await role(guest, 'textbox', 'Як тебе називати?').fill('Мая')
    await role(guest, 'button', 'Приєднатися').click()
    await role(guest, 'link', resume).waitFor()
    check(joins === 1, 'The lost join response produced one membership and no client replay')
    await role(guest, 'link', resume).click()
    await role(guest, 'heading', 'Кімната після збою').waitFor()
    check(new globalThis.URL(guest.url()).pathname === new globalThis.URL(owner.url()).pathname, 'Membership reconciliation opens the same real room')
    await checkLateSuccessAfterBack(guest)
    return { preflight: true, createRequestLost: true, createResponseLost: true, joinResponseLost: true, lateSuccess: true, mutationReplays: 0 }
  } finally {
    await Promise.all([ownerContext.close(), guestContext.close()])
  }
}
