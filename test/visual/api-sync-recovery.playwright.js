// Run against a built app with a disposable local Worker and D1.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = []
  const failures = []
  const report = []
  const check = (result, message) => { if (!result) throw new Error(message) }
  const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true })
  const button = (scope, name) => role(scope, 'button', name)
  const dialog = (scope, name) => role(scope, 'dialog', name)
  const field = (scope, name) => role(scope, 'textbox', name)
  const marker = (tab, prefix) => tab.evaluate((prefix) =>
    Object.entries(globalThis.sessionStorage).find(([key]) => key.startsWith('splitparty:' + prefix + '-review:'))?.[1], prefix)
  const roomLink = (tab) => tab.getByRole('link', { name: /^Увійти до кімнати:/ })
  const request = async (tab, path, status, method = 'GET', data, headers = {}) => {
    if (method === 'POST' && path.endsWith('/expenses')) {
      const { guestId } = await (await tab.request.get(base + '/api/session')).json()
      const { room } = await (await tab.request.get(base + path.slice(0,-9))).json()
      headers = { 'X-SplitParty-Finance': 'expense-create-v5', 'Idempotency-Key': globalThis.crypto.randomUUID(),
        'X-Expected-Guest-Id': guestId, 'X-Membership-Version': String(room.membershipVersion),
        'X-Roster-Version': String(room.rosterVersion), ...headers }
    }
    const result = await tab.request.fetch(base + path, {
      method, data, headers: { Origin: base, 'X-SplitParty-Finance': 'expense-allocation-v4', ...headers },
    })
    check(result.status() === status, method + ' ' + path + ' returned ' + result.status())
    return result.json()
  }
  async function tab() {
    const context = await browser.newContext({ viewport: { width: 1160, height: 850 }, reducedMotion: 'reduce' })
    contexts.push(context)
    context.setDefaultTimeout(12_000)
    return context.newPage()
  }
  const roomFixtures = new Map()
  async function fixture(label) {
    const a = await tab()
    const saved = roomFixtures.get(label)
    if (saved) {
      await a.context().addCookies(saved.cookies)
      await a.goto(base)
      await roomLink(a).click()
      await button(a, 'Додати витрату').waitFor()
      return { ...saved, a }
    }
    await a.goto(base + '/create')
    const sheet = dialog(a, 'Створити кімнату')
    await field(sheet, 'Назва кімнати').fill(label)
    await field(sheet, 'Як тебе називати?').fill('Іра')
    await button(sheet, 'Створити кімнату').click()
    await a.waitForURL('**/rooms/*')
    const url = a.url()
    await a.goto(base)
    await roomLink(a).click()
    await button(a, 'Додати витрату').waitFor()
    const root = '/api' + new globalThis.URL(url).pathname
    const { room } = await request(a, root, 200)
    const invite = await request(a, root + '/invitation', 200)
    const retained = { url, root, room, joinCode: invite.joinCode, cookies: await a.context().cookies(base) }
    roomFixtures.set(label, retained)
    return { a, ...retained }
  }
  async function join(fixture, name) {
    const client = await tab()
    await request(client, '/api/session', 201, 'POST')
    const member = await request(client, '/api/invitations/join', 201, 'POST', { code: fixture.joinCode, displayName: name })
    return { client, id: member.participantId }
  }
  async function instrument(tab, path, method, rejectFirst = false) {
    const requests = []
    await tab.route(path, async (route) => {
      if (route.request().method() !== method) return route.fallback()
      const done = Promise.withResolvers()
      const release = Promise.withResolvers()
      const entry = { done: done.promise, release: release.resolve, delivered: false, request: route.request() }
      const refused = rejectFirst && requests.length === 0
      requests.push(entry)
      try {
        const response = refused ? undefined : await route.fetch()
        done.resolve(response ? { status: response.status(), body: await response.json() } : { status: 409 })
        await release.promise
        await route.fulfill(response ? { response } : { status: 409, json: { error: { code: 'stale_balance_version' } } })
        entry.delivered = true
      } catch (failure) {
        done.reject(failure)
      }
    })
    return requests
  }
  async function committed(writes, index, expected) {
    // Wait for the browser to issue a request before inspecting the held response.
    for (let split = 0; !writes[index] && split < 100; split++) {
      await new Promise((resolve) => globalThis.setTimeout(resolve, 30))
    }
    check(writes[index], 'Expected the browser to submit write ' + (index + 1))
    const receipt = await writes[index].done
    check(receipt.status === expected, 'Worker returned ' + receipt.status + ' for write ' + (index + 1))
    return receipt.body
  }
  async function deliver(tab, write) {
    const finished = tab.waitForEvent('requestfinished', { predicate: (req) => req === write.request })
    write.release()
    await finished
    await tab.evaluate(() => new Promise((resolve) => globalThis.setTimeout(resolve, 120)))
  }
  async function roundTrip(tab, url) {
    await tab.evaluate(() => { globalThis.syncDocumentId = 'same-document' })
    await tab.goBack()
    await roomLink(tab).waitFor()
    await tab.goForward()
    await tab.waitForURL(url)
    await button(tab, 'Додати витрату').waitFor()
    check(await tab.evaluate(() => globalThis.syncDocumentId) === 'same-document', 'Back/Forward preserved the document')
  }
  async function run(label, scenario) {
    try { await scenario(); report.push(label) }
    catch (error) { failures.push(label + ': ' + error.message) }
    finally { await Promise.all(contexts.splice(0).map(context => context.close())) }
  }
  const overview = (root) => base + root + '/expenses?include=active'
  const listExpenses = (root) => root + '/expenses'
  const expenseSheet = (tab) => dialog(tab, 'Додати витрату')
  async function openExpense(tab) {
    await button(tab, 'Додати витрату').click()
    return expenseSheet(tab)
  }
  async function submitExpense(sheet, name) {
    await field(sheet, 'Назва витрати').fill(name)
    await field(sheet, 'Сума').fill('25')
    await button(sheet, 'Зберегти витрату').click()
  }
  async function openProfile(tab, payer = false) {
    const expense = await openExpense(tab)
    await button(expense, payer ? 'Змінити платника' : 'Додати до витрати').click()
    const picker = dialog(tab, payer ? 'Хто оплатив?' : 'Хто ділить витрату?')
    await button(picker, 'Додати нову людину').click()
    return { expense, picker, form: dialog(tab, 'Як звати цю людину?') }
  }
  async function rosterRace(payer) {
    const f = await fixture('Перевірка списку')
    const { a, root } = f
    const { client: b } = await join(f, payer ? 'Данило Б' : 'Данило А')
    const writes = await instrument(a, base + root + '/participants', 'POST')
    const { expense, picker, form } = await openProfile(a, payer)
    await field(form, 'Ім’я або нікнейм').fill('Видалена Оля')
    await button(form, 'Додати').click()
    const participant = await committed(writes, 0, 201)
    const { room } = await request(b, root, 200)
    await request(b, root + '/remove-profile', 200, 'POST', {
      participantId: participant.id, actorVersion: room.membershipVersion, rosterVersion: room.rosterVersion,
    })
    const read = a.waitForResponse((res) => res.url().startsWith(overview(root)) && res.request().method() === 'GET' && res.ok())
    await deliver(a, writes[0])
    await read
    const fresh = await request(a, root, 200)
    check(!fresh.participants.some(({ id }) => id === participant.id), 'the authoritative read omits the removed profile')
    check(await form.isVisible(), 'a removed profile cannot complete the add flow')
    await form.getByRole('alert').filter({ hasText: 'Цього профілю вже немає' }).waitFor()
    await a.keyboard.press('Escape')
    await form.waitFor({ state: 'hidden' })
    check(await role(picker, payer ? 'radio' : 'checkbox', 'Видалена Оля').count() === 0,
      'removed profile is absent from the cached picker roster')
    await button(picker, 'Готово').click()
    check(await expense.getByText('Видалена Оля', { exact: true }).count() === 0, 'removed profile is not selected')
    check(writes.length === 1, 'no automatic profile write')
  }
  async function acknowledgedAdd() {
    const f = await fixture('Підтверджене додавання')
    const { a, root, url } = f
    const writes = await instrument(a, base + root + '/participants', 'POST')
    const { picker, form } = await openProfile(a)
    await field(form, 'Ім’я або нікнейм').fill('Оля')
    await button(form, 'Додати').click()
    const participant = await committed(writes, 0, 201)
    const unavailable = (route) => route.request().method() === 'GET' ? route.fulfill({ status: 503 }) : route.fallback()
    await a.route(overview(root) + '*', unavailable)
    await deliver(a, writes[0])
    const confirmedWarning = form.getByRole('alert').filter({ hasText: 'Людину додано, але список не оновився' })
    await confirmedWarning.waitFor()
    await button(form, 'Додати').click()
    await confirmedWarning.waitFor()
    check(writes.length === 1, 'the confirmed-add warning survives a second failed read without another POST')
    await a.unroute(overview(root) + '*', unavailable)
    await button(form, 'Додати').click()
    await form.waitFor({ state: 'hidden' })
    check(await role(picker, 'checkbox', 'Оля').isChecked(), 'the read-only retry selects the authoritative profile')
    const details = await request(a, root, 200)
    check(writes.length === 1 && details.participants.filter(({ displayName }) => displayName === 'Оля')[0].id === participant.id,
      'the retry keeps the original profile and sends no second POST')
    await button(picker, 'Додати нову людину').click()
    await field(form, 'Ім’я або нікнейм').fill('Пізній профіль')
    await button(form, 'Додати').click()
    await committed(writes, 1, 201)
    let lateReads = 0
    await a.goBack()
    await a.waitForURL(base + '/')
    const countRead = (req) => { if (req.url().startsWith(overview(root)) && req.method() === 'GET') lateReads++ }
    a.on('request', countRead)
    await deliver(a, writes[1])
    a.off('request', countRead)
    check(lateReads === 0 && a.url() === base + '/', 'an unmounted editor does not start a stale room read or change route')
    await a.goForward()
    await a.waitForURL(url)
  }
  async function claimedProfileRetry(payer, state) {
    const { a, root, room, joinCode } = await fixture('Перевірка участі після додавання')
    const b = await tab()
    await request(b, '/api/session', 201, 'POST')
    const writes = await instrument(a, base + root + '/participants', 'POST')
    const { expense, picker, form } = await openProfile(a, payer)
    const profileName = 'Оля ' + (payer ? 'платник ' : 'учасник ') + state
    await field(form, 'Ім’я або нікнейм').fill(profileName)
    await button(form, 'Додати').click()
    const { id } = await committed(writes, 0, 201)
    const unavailable = (route) => route.request().method() === 'GET' ? route.fulfill({ status: 503 }) : route.fallback()
    await a.route(overview(root) + '*', unavailable)
    await deliver(a, writes[0])
    await form.getByRole('alert').filter({ hasText: 'Людину додано, але список не оновився' }).waitFor()

    const beforeClaim = await request(a, root, 200)
    const claim = await request(b, '/api/invitations/join', 200, 'POST', {
      code: joinCode, participantId: id, rosterVersion: beforeClaim.room.rosterVersion,
    })
    check(claim.participantId === id, 'the other browser claims the same confirmed ID')
    if (state === 'left') {
      const current = (await request(b, root, 200)).room
      await request(b, root + '/membership', 200, 'POST', {
        action: 'leave', actorVersion: current.membershipVersion, rosterVersion: current.rosterVersion,
      })
    } else if (state === 'kicked') {
      const current = await request(a, root, 200)
      const subject = current.participants.find((person) => person.id === id)
      await request(a, root + '/membership', 200, 'POST', {
        action: 'kick', actorVersion: current.room.membershipVersion, rosterVersion: current.room.rosterVersion,
        subjectId: id, subjectVersion: subject.membershipVersion,
      })
    }

    await a.unroute(overview(root) + '*', unavailable)
    const read = a.waitForResponse((res) => res.url().startsWith(overview(root)) && res.request().method() === 'GET' && res.ok())
    await button(form, 'Додати').click()
    await read
    const fresh = await request(a, root, 200)
    const profile = fresh.participants.find((person) => person.id === id)
    check(profile?.claimed && profile.membershipState === state, 'the successful retry reads the claimed ID and its current membership state')
    const choice = picker.locator(`input[value="${id}"]`)
    if (state === 'active') {
      await form.waitFor({ state: 'hidden' })
      check(await choice.isChecked(), 'a profile claimed by another active participant remains eligible')
    } else {
      const warning = form.getByRole('alert').filter({ hasText: 'Цей профіль більше не бере участі в кімнаті' })
      const rejected = await Promise.race([warning.waitFor().then(() => true), form.waitFor({ state: 'hidden' }).then(() => false)])
      check(rejected, 'a departed profile must not complete the add flow')
      await a.keyboard.press('Escape')
      await form.waitFor({ state: 'hidden' })
      check(await choice.count() === 0 && await picker.locator(`input[value="${room.participantId}"]`).isChecked(),
        'the original selection remains and the historical ID is absent from the picker')
      await button(picker, 'Готово').click()
      check(await expense.getByText(profileName, { exact: true }).count() === 0, 'the departed profile is absent from the expense selection')
    }
    check(writes.length === 1, 'recovery did not repeat the add POST')
  }
  async function overlap(f, markerName, writes, expected, start, review, firstStatus = expected) {
    const { a, url } = f
    await start(0)
    await committed(writes, 0, firstStatus)
    const first = await marker(a, markerName)
    check(first, 'first attempt has a tab-scoped marker')
    await roundTrip(a, url)
    await review(true)
    await start(1)
    await committed(writes, 1, expected)
    const second = await marker(a, markerName)
    check(second && !writes[1].delivered && (markerName === 'settlement' ? second === '1' : second !== first),
      'second attempt has its own pending marker')
    await deliver(a, writes[0])
    check(await marker(a, markerName) === second && !writes[1].delivered, 'old completion preserves the newer pending marker')
    await a.reload()
    await review(false)
    check(writes.length === 2, 'reload review did not replay a write')
    writes[1].release()
  }
  async function expenseOverlap() {
    const f = await fixture('Повторне відкриття витрат')
    const writes = await instrument(f.a, base + listExpenses(f.root), 'POST')
    await overlap(f, 'expense-create', writes, 201, async (index) => {
      if (!index) await openExpense(f.a)
      await submitExpense(expenseSheet(f.a), index ? 'Покупка Б' : 'Покупка А')
    }, async (acknowledge) => {
      const expense = await openExpense(f.a)
      const review = role(expense, 'region', 'Перевірка витрати')
      await button(review, 'Повторити збереження').waitFor()
      await review.getByText(acknowledge ? 'Покупка А' : 'Покупка Б', { exact: false }).waitFor()
      if (acknowledge) await button(review, 'Почати нову покупку').click()
    })
  }
  async function settlementOverlap() {
    const f = await fixture('Повторне відкриття підрахунків')
    const { a, root, room } = f
    const peer = await join(f, 'Мая')
    const descriptions = ['Підрахунок А', 'Підрахунок Б']
    for (const description of descriptions) await request(a, listExpenses(root), 201, 'POST', {
      description, amount: 100, payerId: peer.id, consumerIds: [room.participantId],
    })
    // Refresh the already mounted room after creating the fixtures through the API.
    await a.reload()
    const writes = await instrument(a, base + root + '/settlements', 'POST', true)
    await overlap(f, 'settlement', writes, 201, async () => {
      await button(a, 'Порахувати всі').click()
      await button(dialog(a, 'Порахувати всі витрати?'), 'Підтвердити розрахунок').click()
    }, async (acknowledge) => {
      await button(a, 'Перевірити стан підрахунку').click()
      const review = dialog(a, 'Стан підрахунку')
      await button(review, 'Оновити стан').click()
      await review.getByText(acknowledge ? 'Підрахунок А' : 'Підрахунок Б', { exact: false }).waitFor()
      const acknowledged = button(review, 'Переглянув стан')
      await acknowledged.waitFor()
      if (acknowledge) { await acknowledged.click(); await review.waitFor({ state: 'hidden' }) }
    }, 409)
  }
  try {
    await run('SP-001 authoritative roster for consumers', () => rosterRace(false))
    await run('SP-001 authoritative roster for payer', () => rosterRace(true))
    await run('SP-001 acknowledged read retry and stale scope', acknowledgedAdd)
    for (const payer of [false, true]) {
      for (const state of ['left', 'kicked', 'active']) {
        await run(`SP-001 claimed profile retry · ${payer ? 'payer' : 'consumers'} · ${state}`, () => claimedProfileRetry(payer, state))
      }
    }
    await run('SP-009 expense', expenseOverlap)
    await run('SP-009 settlement', settlementOverlap)
    if (failures.length) throw new Error(JSON.stringify({ passed: report, failures }))
    return report
  } finally {
    await Promise.all(contexts.map((context) => context.close()))
  }
}
