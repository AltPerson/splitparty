// Rendered-browser acceptance against disposable local Worker/D1/DO only.
// Build first. Optional external Playwright: SPLITPARTY_PLAYWRIGHT_PACKAGE=<package directory>.
// Installed Edge: SPLITPARTY_BROWSER_CHANNEL=msedge; headed: SPLITPARTY_HEADED=1.
// SPLITPARTY_MANUAL=1 keeps the headed browser and disposable server open after smoke.
// This runner does not replace manual native-window focus/hidden-tab acceptance.
import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { writeFileSync } from 'node:fs'
import { URL } from 'node:url'
import { createInterface } from 'node:readline/promises'
import process from 'node:process'
import console from 'node:console'
import { financeHeaders, startRuntime, require } from './runtime.mjs'

const { chromium } = require(process.env.SPLITPARTY_PLAYWRIGHT_PACKAGE ?? 'playwright')
const browser = await chromium.launch({ headless: process.env.SPLITPARTY_HEADED !== '1' && process.env.SPLITPARTY_MANUAL !== '1',
  ...(process.env.SPLITPARTY_BROWSER_CHANNEL ? { channel: process.env.SPLITPARTY_BROWSER_CHANNEL } : {}),
  ...(process.env.SPLITPARTY_BROWSER_EXECUTABLE ? { executablePath: process.env.SPLITPARTY_BROWSER_EXECUTABLE } : {}) })
let runtime
const checks = [], errors = []
const settlementRefreshCosts = []

async function until(predicate, label, timeout = 10_000) {
  const deadline = Date.now() + timeout
  do { if (await predicate()) return; await pause(30) } while (Date.now() < deadline)
  throw new Error('Timed out: ' + label)
}
async function call(actor, path, method = 'GET', data, extra = {}) {
  const response = await actor.context.request.fetch(runtime.origin + path, { method,
    headers: { Origin: runtime.origin, ...financeHeaders(method, path),
      ...(actor.id ? { 'X-Expected-Guest-Id': actor.id } : {}), ...extra },
    ...(data !== undefined ? { data } : {}) })
  const text = await response.text()
  assert.ok(response.ok(), method + ' ' + path + ': ' + response.status() + ' ' + text)
  return text ? JSON.parse(text) : null
}
async function actor() {
  const actor = { context: await browser.newContext({ locale: 'uk-UA', reducedMotion: 'reduce' }) }
  actor.id = (await call(actor, '/api/session', 'POST')).guestId
  return actor
}
const text = page => page.locator('body').textContent()
const has = async (page, value) => (await text(page)).includes(value)

try {
  runtime = await startRuntime()
  const owner = await actor(), member = await actor()
  const created = await call(owner, '/api/rooms', 'POST', { name: 'Browser live smoke', displayName: 'Owner' })
  const room = created.room.id, path = '/api/rooms/' + room
  await call(member, '/api/invitations/join', 'POST', { token: created.invitationUrl.split('#')[1], displayName: 'Member' })
  const a = await owner.context.newPage(), b = await member.context.newPage()
  const ready = [0, 0], writes = []
  for (const [i, page] of [a, b].entries()) {
    page.on('pageerror', error => errors.push(error.message))
    page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
      if (typeof payload === 'string' && payload.startsWith('{') && JSON.parse(payload).type === 'ready') ready[i]++
    }))
  }
  b.on('request', request => { if (request.method() !== 'GET' && new URL(request.url()).pathname !== path + '/settlements/preview') writes.push({ url: request.url(), method: request.method() }) })
  await Promise.all([a, b].map(page => page.goto(runtime.origin + '/rooms/' + room)))
  await until(() => ready.every(count => count > 0), 'two authenticated browser subscriptions')
  for (const page of [a, b]) {
    await page.getByRole('heading', { name: 'Browser live smoke', exact: true }).waitFor()
    assert.equal(await page.locator('html').evaluate(element => element.ownerDocument.visibilityState), 'visible',
      'Both test windows must be visible for push acceptance')
  }
  const intent = async () => {
    const { room } = await call(owner, path)
    return { 'X-Membership-Version': String(room.membershipVersion), 'X-Roster-Version': String(room.rosterVersion) }
  }
  const free = await call(owner,path + '/participants','POST',{displayName:'Free profile'})
  await until(async () => await has(a,'3/15') && await has(b,'3/15'),'free profile appears on both pages')
  const roster = await call(owner,path)
  await call(owner,path + '/remove-profile','POST',{participantId:free.id,
    actorVersion:roster.room.membershipVersion,rosterVersion:roster.room.rosterVersion})
  await until(async () => await has(a,'2/15') && await has(b,'2/15'),'removed profile disappears')
  checks.push('roster changes reach both pages')
  const fields = { description: 'Realtime supper', amount: 12300, payerId: created.room.participantId,
    consumerIds: (await call(owner, path)).participants.map(person => person.id) }
  const add = async description => (await call(owner, path + '/expenses', 'POST', { ...fields, description }, await intent())).expense
  const remove = async expense => call(owner, path + '/expenses/' + expense.id, 'DELETE', { expectedRevision: expense.revision }, await intent())
  const overview = url => url.pathname === path + '/expenses' && url.searchParams.get('include') === 'active'
  assert.equal(await b.locator('.history-entry, .calculations-entry').count(), 0)
  const draft = b.locator('dialog[open]')
  const save = draft.getByRole('button', { name: 'Зберегти витрату', exact: true })
  const description = draft.getByLabel('Назва витрати', { exact: true })
  const amount = draft.getByLabel('Сума', { exact: true })
  await b.getByRole('button', { name: 'Додати витрату', exact: true }).click()
  await description.fill('My kept draft'); await amount.fill('17,50')
  const saved = await add('Realtime supper')
  await until(async () => await has(a, 'Realtime supper') && await has(b, 'Realtime supper'), 'push add without focus/reload')
  assert.equal(await description.inputValue(), 'My kept draft')
  assert.equal(await amount.inputValue(), '17,50')
  assert.ok(await has(b, 'Ліміти кімнати · 98%'))
  const edited = (await call(owner, path + '/expenses/' + saved.id, 'PATCH',
    { ...fields, description: 'Edited supper', amount: 15000, expectedRevision: saved.revision }, await intent())).expense
  await until(async () => await has(b, 'Edited supper') && !await has(b, 'Realtime supper'), 'push edit')
  await call(owner,path + '/expenses','POST',{...fields,description:'Recovered signal'},
    {...await intent(),'X-Test-Drop-Notify':'1'})
  await pause(500)
  assert.equal(await has(b,'Recovered signal'),false)
  await runtime.control(room,'repair')
  await until(() => has(b,'Recovered signal'),'repair recovers missing signal')
  assert.equal(await description.inputValue(),'My kept draft')
  checks.push('repair after missing notification preserves draft')
  const temporary = await add('Delete this expense')
  await until(() => has(b, 'Delete this expense'), 'temporary expense arrives')
  await remove(temporary)
  await until(async () => !await has(b, 'Delete this expense'), 'push delete')
  checks.push('two independent browser contexts: saved add/edit/delete and usage update without focus or reload')

  await pause(500)
  const idleReads = runtime.requests.filter(request => request.method === 'GET' && request.path.startsWith(path)).length
  await pause(1200)
  assert.equal(runtime.requests.filter(request => request.method === 'GET' && request.path.startsWith(path)).length, idleReads)
  const previousReady = ready[1]
  await member.context.setOffline(true)
  await until(() => has(b, 'Немає мережі.'), 'browser offline notice')
  await add('Added while offline')
  await member.context.setOffline(false)
  await until(async () => ready[1] > previousReady && await has(b, 'Added while offline'), 'online reconnect and snapshot')
  assert.equal(await description.inputValue(), 'My kept draft')
  checks.push('idle has no HTTP polling; browser offline/online reconnect preserves the open draft')

  let lastFilled
  const occupied = (await call(owner, path + '/expenses?include=active')).expenses.length
  for (let i = occupied; i < 50; i++) lastFilled = await add('Capacity ' + i)
  await until(async () => await save.isDisabled() && await has(b, 'Ліміт вичерпано · 0%'), '50 occupied slots block the open draft')
  assert.equal(await description.inputValue(), 'My kept draft')
  assert.equal(await amount.inputValue(), '17,50')
  assert.equal(writes.length, 0, 'The draft must never submit automatically')
  await remove(lastFilled)
  await until(async () => !await save.isDisabled(), '50→49 slots enable the same draft')
  await draft.getByRole('button', { name: 'Змінити платника' }).click()
  const payerPicker = b.getByRole('dialog', { name: 'Хто оплатив?' })
  await payerPicker.getByRole('radio', { name: 'Owner' }).check()
  await payerPicker.getByRole('button', { name: 'Готово' }).click()
  await payerPicker.waitFor({state:'hidden'})
  await draft.getByRole('button', { name: 'Додати до витрати' }).click()
  const picker = b.getByRole('dialog', { name: 'Хто ділить витрату?' })
  await picker.getByRole('checkbox', { name: 'Owner' }).uncheck()
  await call(owner, path + '/participants', 'POST', { displayName: 'While editing' })
  const newcomer = await actor()
  await call(newcomer, '/api/invitations/join', 'POST', { token: created.invitationUrl.split('#')[1], displayName: 'New guest' })
  for (const name of ['While editing', 'New guest', 'Owner']) {
    assert.equal(await picker.getByRole('checkbox', { name, exact: true }).isChecked(), false)
  }
  assert.equal(await picker.getByRole('checkbox', { name: 'Я', exact: true }).isChecked(), true)
  await picker.getByRole('button', { name: 'Готово' }).click()
  await picker.waitFor({state:'hidden'})
  assert.equal(await description.inputValue(), 'My kept draft')
  assert.equal(await amount.inputValue(), '17,50')
  checks.push('an open picker sees new free and joined profiles without changing the selected payer or consumers')

  const previewButton = a.getByRole('button', { name: /^Порахувати всі/ })
  const previewDialog = a.getByRole('dialog', { name: 'Порахувати всі витрати?' })
  const confirmFinal = previewDialog.getByRole('button', { name: 'Підтвердити розрахунок' })
  const refreshPreview = previewDialog.getByRole('button', { name: 'Оновити підрахунок' })
  const previewList = previewDialog.getByRole('list', {name:'Усі витрати'})
  await previewButton.click()
  await until(() => confirmFinal.isEnabled(), 'organizer reviews all 49 pending expenses')
  const originalDialog = await previewDialog.elementHandle()
  const finalPosts = () => runtime.requests.filter(request => request.method === 'POST' && request.path === path + '/settlements').length
  const postsBeforeAdd = finalPosts()
  await save.click()
  await draft.waitFor({ state: 'hidden', timeout: 8000 })
  await previewDialog.getByRole('alert').filter({hasText:'Вибрані витрати змінилися'}).waitFor()
  assert.equal(await confirmFinal.isDisabled(), true)
  assert.equal(finalPosts(), postsBeforeAdd)

  let failedReadAttempts = 0
  const failure = route => {
    failedReadAttempts++
    return route.fulfill({status:503, json:{error:{code:'expense_operation_failed'}}})
  }
  await a.route(overview, failure)
  await refreshPreview.click()
  await previewDialog.getByRole('alert').filter({hasText:'Не вдалося оновити підрахунок'}).waitFor()
  assert.equal(failedReadAttempts, 1)
  assert.equal(await confirmFinal.isDisabled(), true)
  assert.equal(await previewList.getByText('My kept draft', {exact:true}).count(), 0)
  assert.equal(finalPosts(), postsBeforeAdd)
  await a.unroute(overview, failure)

  async function refreshSettlement(label) {
    const before = runtime.requests.length
    await refreshPreview.evaluate(button => { button.click(); button.click() })
    await until(() => confirmFinal.isEnabled(), label)
    const calls = runtime.requests.slice(before).filter(request =>
      overview(new URL(request.path, runtime.origin)) || request.path === path + '/settlements/preview')
    assert.deepEqual(calls.map(({method}) => method), ['GET','POST'])
    settlementRefreshCosts.push({ label, calls: calls.map(({method,meter}) => ({method,meter})) })
    assert.equal(await originalDialog.evaluate(dialog => dialog.open && dialog.isConnected), true)
    assert.equal(await previewDialog.locator('.confirm-total').evaluate(el => el.ownerDocument.activeElement === el), true)
    assert.equal(finalPosts(), postsBeforeAdd)
  }
  await refreshSettlement('refresh after concurrent addition')
  await previewList.getByText('My kept draft', {exact:true}).waitFor()

  await call(owner, path + '/expenses/' + edited.id, 'PATCH',
    { ...fields, description: 'Latest supper', amount: 16800, expectedRevision: edited.revision }, await intent())
  const deleted = (await call(owner, path + '/expenses?include=active')).expenses.find(expense => expense.description === 'Recovered signal')
  await remove(deleted)
  await refreshPreview.waitFor()
  assert.equal(await confirmFinal.isDisabled(), true)
  await until(async () => !await a.locator('.expense-section').getByText('Recovered signal', {exact:true}).count(), 'deletion arrives before refresh')
  await refreshSettlement('refresh after concurrent edit and deletion')
  await previewList.getByText('Latest supper', {exact:true}).waitFor()
  assert.equal(await previewList.getByText('Recovered signal', {exact:true}).count(), 0)
  await a.keyboard.press('Escape')
  await previewDialog.waitFor({state:'hidden'})
  checks.push('the same settlement dialog refreshes added, edited and deleted expenses, retries failed reads and never auto-finalizes')
  await until(() => has(b, 'My kept draft'), 'explicit save visible')
  assert.deepEqual(writes, [{ url: runtime.origin + path + '/expenses', method: 'POST' }])
  const stored = (await call(owner, path + '/expenses?include=active')).expenses.find(expense => expense.description === 'My kept draft')
  const storedRoster = await call(owner, path)
  assert.equal(stored.amount,1750)
  assert.equal(stored.payerId,created.room.participantId)
  assert.deepEqual(stored.consumerIds,[storedRoster.participants.find(person => person.displayName === 'Member').id])
  assert.equal(await runtime.db.prepare('SELECT count(*) AS n FROM expenses WHERE room_id=? AND description=?')
    .bind(room, 'My kept draft').first('n'), 1)
  checks.push('50→49 slots preserve draft fields and commit exactly one explicit save')

  const memberPreview = b.getByRole('dialog', { name: 'Попередній підрахунок' })
  const memberList = memberPreview.getByRole('list', { name: 'Усі витрати' })
  await b.getByRole('button', { name: 'Переглянути підрахунок' }).click()
  await memberList.getByText('Latest supper', { exact: true }).waitFor()
  const memberDialog = await memberPreview.elementHandle()
  const latest = (await call(owner, path + '/expenses?include=active')).expenses.find(expense => expense.id === edited.id)
  await call(owner, path + '/expenses/' + edited.id, 'PATCH',
    { ...fields, description: 'Supper updated for everyone', amount: 19200, expectedRevision: latest.revision }, await intent())
  const memberRefresh = memberPreview.getByRole('button', { name: 'Оновити підрахунок' })
  await memberRefresh.click()
  const refreshedExpense = memberList.getByRole('listitem').filter({ hasText: 'Supper updated for everyone' })
  await refreshedExpense.getByText('192 ₴', { exact: true }).waitFor()
  assert.equal(await memberDialog.evaluate(dialog => dialog.open && dialog.isConnected), true)
  assert.equal(await memberPreview.getByRole('button', { name: 'Підтвердити розрахунок' }).count(), 0)
  assert.equal(finalPosts(), postsBeforeAdd)
  await b.keyboard.press('Escape')
  await memberPreview.waitFor({ state: 'hidden' })
  checks.push('a room member refreshes updated amounts in the same read-only preview')

  await b.getByRole('button', { name: 'Додати витрату', exact: true }).click()
  await description.fill('Final draft'); await amount.fill('17,50')
  await previewButton.click()
  await until(() => confirmFinal.isEnabled(), 'organizer can open the current settlement')
  const current = (await call(owner, path + '/expenses?include=active')).expenses
  await call(owner, path + '/settlements', 'POST', { confirmed: true,
    selection: current.map(expense => ({ expenseId: expense.id, expectedRevision: expense.revision })) }, await intent())
  await until(async () => await save.isDisabled() && await has(b, 'Фінальний підрахунок уже збережено'), 'final blocks draft save')
  assert.equal(await description.inputValue(), 'Final draft')
  assert.equal(await amount.inputValue(), '17,50')
  assert.equal(writes.length, 1, 'Finalization must not cause a participant mutation')
  await until(() => confirmFinal.isDisabled(), 'terminal settlement stays blocked')
  assert.equal(await refreshPreview.count(), 0)
  await a.keyboard.press('Escape')
  await previewDialog.waitFor({state:'hidden'})
  checks.push('another participant finalizes: open draft remains intact with saving disabled')
  for (const [title, endpoint, loaded] of [
    ['Вже пораховані', '**/expenses?*pairedHistory=1', 'My kept draft'],
    ['Мої розрахунки', url => url.pathname===path+'/expenses' && url.searchParams.get('include')==='active' &&
      url.searchParams.get('personal')==='1', 'Мені переказати'],
  ]) {
    const gate = Promise.withResolvers()
    const entry = a.getByRole('button', { name: new RegExp(title) })
    const dialog = a.getByRole('dialog', { name: title })
    await a.route(endpoint, async route => {
      await gate.promise
      await route.continue()
    })
    try {
      await entry.click()
      await dialog.locator('[role="status"] .skeleton').waitFor({ timeout: 4000 })
      assert.equal(await dialog.getByText(loaded, { exact: true }).count(), 0)
      assert.equal(await dialog.locator('.room-detail-content').getByRole('alert').count(), 0)
    } finally {
      gate.resolve()
    }
    await dialog.getByText(loaded, { exact: true }).first().waitFor()
    assert.equal(await dialog.locator('.skeleton').count(), 0)
    if (title === 'Вже пораховані') {
      assert.equal(await dialog.getByRole('heading', { name: /^Підрахунок №/ }).count(), 0)
    } else {
      const header = dialog.locator('.sheet-header')
      assert.equal(await header.getByText('Browser live smoke', { exact: true }).count(), 0)
      assert.equal(await header.getByRole('button').count(), 1)
      assert.equal(await header.getByRole('button', { name: 'Закрити вікно' }).count(), 1)
    }
    await a.unroute(endpoint)
    await a.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
  }
  checks.push('history and personal calculations show skeletons during a delayed read, then finalized content')
  // A panel opened offline may join a passive overview that started before
  // connectivity was lost. Its later projection read must also stay passive.
  const release = Promise.withResolvers()
  let held = false
  const personalActivity = []
  const observePersonal = request => {
    const url = new URL(request.url())
    if (overview(url) && url.searchParams.get('personal') === '1') {
      personalActivity.push(request.headers()['x-session-activity'] ?? null)
    }
  }
  await a.route(overview, async route => {
    if (new URL(route.request().url()).searchParams.get('personal') === '1') return route.continue()
    const response = await route.fetch()
    held = true
    await release.promise
    await route.fulfill({ response })
  })
  a.on('request', observePersonal)
  const panel = a.getByRole('dialog', { name: 'Мої розрахунки' })
  try {
    const { room: currentRoom } = await call(owner, path)
    await call(owner, path + '/rename', 'POST', { name: 'Browser live smoke updated',
      actorVersion: currentRoom.membershipVersion, nameRevision: currentRoom.nameRevision })
    await until(() => held, 'held passive overview')
    await owner.context.setOffline(true)
    await a.getByRole('button', { name: 'Мої розрахунки', exact: true }).click()
    await owner.context.setOffline(false)
    release.resolve()
    await panel.getByText('Мені переказати').waitFor()
    assert.ok(personalActivity.length > 0, 'Reconnect obtains the current personal projection')
    assert.ok(personalActivity.every(value => value === null), 'An offline open must not mark the reconnect as explicit')
  } finally {
    release.resolve()
    a.off('request', observePersonal)
    await owner.context.setOffline(false)
    await a.unroute(overview)
  }
  await a.keyboard.press('Escape')
  await panel.waitFor({ state: 'hidden' })
  checks.push('opening personal calculations offline during a passive read keeps the reconnect passive')

  await call(owner,path + '/delete','POST')
  await until(async () => !await has(b,'Final draft') && !await has(b,'Browser live smoke') &&
    (await b.locator('dialog[open]').count()) === 0,'deletion clears open draft and room')
  checks.push('room deletion closes stale views')
  const returningHost = await actor(), returningGuest = await actor()
  const returningRoom = await call(returningHost, '/api/rooms', 'POST', { name: 'Return fixture', displayName: 'Returning host' })
  const returningPath = '/api/rooms/' + returningRoom.room.id
  const returningToken = returningRoom.invitationUrl.split('#')[1]
  const { participantId } = await call(returningGuest, '/api/invitations/join', 'POST',
    { token: returningToken, displayName: 'Returning guest' })
  const late = await call(returningHost, returningPath + '/participants', 'POST', { displayName: 'Late guest' })
  const hostDetail = (await call(returningHost, returningPath)).room
  const returningIntent = { 'X-Membership-Version': String(hostDetail.membershipVersion), 'X-Roster-Version': String(hostDetail.rosterVersion) }
  const { expense: returningExpense } = await call(returningHost, returningPath + '/expenses', 'POST', {
    description: 'Shared lunch', amount: 20000, payerId: hostDetail.participantId, consumerIds: [hostDetail.participantId, participantId],
  }, returningIntent)
  const hostPage = await returningHost.context.newPage({ viewport: { width: 900, height: 800 } })
  await hostPage.goto(runtime.origin + '/rooms/' + returningRoom.room.id)
  const actions = hostPage.getByRole('group', { name: 'Учасники кімнати' })
  const invite = actions.getByRole('button', { name: 'Запросити друзів' })
  await actions.getByRole('button', { name: /^Люди,/ }).waitFor()
  assert.ok((await invite.boundingBox()).width < (await actions.boundingBox()).width)
  await call(returningHost, returningPath + '/settlements', 'POST',
    { confirmed: true, selection: [{ expenseId: returningExpense.id, expectedRevision: returningExpense.revision }] }, returningIntent)
  await invite.waitFor({ state: 'hidden' })
  await hostPage.getByRole('button', { name: /^Люди,/ }).click()
  assert.equal(await hostPage.getByRole('button',{name:'Додати людину'}).count(),0)
  await hostPage.getByRole('button', { name: 'Запросити · Late guest' }).waitFor()
  const memberPage = await returningGuest.context.newPage({ viewport: { width: 320, height: 800 } })
  await memberPage.goto(runtime.origin + '/rooms/' + returningRoom.room.id)
  await memberPage.getByRole('button', { name: /^Люди,/ }).click()
  await memberPage.getByRole('button', { name: 'Запросити · Late guest' }).click()
  const profileDialog = memberPage.getByRole('dialog', { name: 'Одноразове запрошення' })
  await profileDialog.getByRole('button', { name: 'Створити посилання' }).click()
  const link = profileDialog.locator('.invite-preview code')
  await link.waitFor()
  const qr = profileDialog.getByRole('img', { name: 'QR-код запрошення' })
  await qr.waitFor()
  const qrBounds = await qr.boundingBox()
  assert.ok(qrBounds && qrBounds.width > 0 && qrBounds.width === qrBounds.height)
  const personalLink = await link.textContent()
  assert.ok(await profileDialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1))
  const lateGuest = await actor()
  const latePage = await lateGuest.context.newPage({ viewport: { width: 320, height: 800 } })
  await latePage.goto(runtime.origin)
  const code = latePage.getByLabel('Є код кімнати?')
  const enter = latePage.getByRole('button', { name: 'Приєднатися до кімнати', exact: true })
  await code.fill(returningRoom.joinCode)
  await enter.click()
  await latePage.getByText('Після підрахунку потрібне одноразове запрошення від учасника кімнати.', { exact: true }).waitFor()
  assert.equal(await latePage.getByText('Return fixture', { exact: true }).count(), 0)
  await latePage.goto(personalLink)
  const lateJoin = latePage.getByRole('dialog', { name: 'Приєднатися до кімнати' })
  await lateJoin.getByRole('heading', { name: 'Return fixture' }).waitFor()
  await lateJoin.getByText('Пораховано', { exact: true }).waitFor()
  assert.ok(await lateJoin.locator('.entry-modal-hero').isVisible())
  assert.equal(await lateJoin.getByRole('radio').count(), 0)
  assert.ok(await lateJoin.evaluate(element => element.scrollWidth <= element.clientWidth + 1))
  const invitedRoster = lateJoin.getByRole('region', { name: 'Уже в кімнаті · 2' })
  await invitedRoster.getByText('Returning host', { exact: true }).waitFor()
  await invitedRoster.getByText('Returning guest', { exact: true }).waitFor()
  assert.equal(await invitedRoster.getByRole('listitem').count(), 2)
  await lateJoin.getByRole('button', { name: 'Приєднатися як Late guest', exact: true }).click()
  await latePage.waitForURL(runtime.origin + '/rooms/' + returningRoom.room.id)
  assert.equal((await call(lateGuest, returningPath)).room.participantId, late.id)
  assert.equal(await latePage.getByRole('button', { name: 'Запросити друзів' }).count(), 0)
  await latePage.getByRole('button', { name: /^Люди,/ }).click()
  assert.equal(await latePage.getByRole('button', { name: /^Запросити ·/ }).count(), 0)
  const outsider = await actor()
  const outsiderPage = await outsider.context.newPage()
  await outsiderPage.goto(runtime.origin)
  await outsiderPage.getByLabel('Є код кімнати?').fill(returningRoom.joinCode)
  await outsiderPage.getByRole('button', { name: 'Приєднатися до кімнати', exact: true }).click()
  await outsiderPage.locator('.field-error').getByText('Кімната недоступна.', { exact: true }).waitFor()
  assert.equal(await outsiderPage.getByText('Return fixture', { exact: true }).count(), 0)
  assert.equal(await outsiderPage.getByRole('dialog').count(), 0)
  checks.push('active regular member shares a finalized free profile via People as a link or QR; code errors are inline without a preview')
  const returningDetail = (await call(returningGuest, returningPath)).room
  await call(returningGuest, returningPath + '/membership', 'POST',
    { action: 'leave', actorVersion: returningDetail.membershipVersion, rosterVersion: returningDetail.rosterVersion })
  const anotherHost = await actor()
  const another = await call(anotherHost, '/api/rooms', 'POST', { name: 'Another room', displayName: 'Another host' })
  await call(returningGuest, '/api/invitations/join', 'POST',
    { token: another.invitationUrl.split('#')[1], displayName: 'Returning guest' })
  const guestPage = await returningGuest.context.newPage({ viewport: { width: 320, height: 800 } })
  await guestPage.goto(runtime.origin + '/')
  await guestPage.getByRole('region', { name: 'Мої кімнати' }).getByText('Another room', { exact: true }).waitFor()
  const former = guestPage.getByRole('region', { name: 'Розрахунки з попередніх кімнат' })
  await former.getByText('Return fixture', { exact: true }).waitFor()
  await former.getByText('Пораховано', { exact: true }).waitFor()
  await former.getByRole('img', { name: /^2 людини: (Returning host, Late guest|Late guest, Returning host)$/ }).waitFor()
  assert.equal(await former.locator('[title="Returning host"]').count(), 1)
  for (const title of ['Твій ліміт', 'Нових кімнат сьогодні']) {
    assert.equal(await guestPage.locator(`.creation-limit-counts [title="${title}"]`).count(), 1)
  }
  const wallet = former.getByRole('link', { name: 'Переглянути розрахунки: Return fixture' })
  assert.equal(await wallet.getAttribute('title'), 'Переглянути розрахунки')
  await wallet.click()
  const formerCalculation = guestPage.getByRole('dialog', { name: 'Мої розрахунки' })
  await formerCalculation.getByText('Мені мають переказати', { exact: true }).waitFor()
  await formerCalculation.getByText('Мені переказати', { exact: true }).waitFor()
  await formerCalculation.getByText(/100\s*₴/).first().waitFor()
  const noIncoming = formerCalculation.locator('.transfer-section-incoming')
  assert.equal(await noIncoming.locator('summary').count(), 0)
  assert.equal(await noIncoming.locator('.transfer-heading > svg').count(), 0)
  assert.equal(await noIncoming.getByText(/За підтвердженими витратами сума становить/).count(), 0)
  await guestPage.keyboard.press('Escape')
  const returnLink = former.getByRole('link', { name: 'Повернутися до кімнати: Return fixture' })
  await returnLink.click()
  const returnSheet = guestPage.getByRole('dialog', { name: 'Повернутися до кімнати' })
  await returnSheet.getByRole('heading', { name: 'Return fixture' }).waitFor()
  await returnSheet.getByText('Пораховано', { exact: true }).waitFor()
  await returnSheet.getByRole('img', { name: /^2 людини: (Returning host, Late guest|Late guest, Returning host)$/ }).waitFor()
  assert.equal(await returnSheet.getByText('Твій профіль', { exact: true }).count(), 0)
  assert.ok(await returnSheet.evaluate(element => element.scrollWidth <= element.clientWidth + 1))
  await returnSheet.getByRole('button', { name: 'Повернутися як Returning guest' }).click()
  await guestPage.waitForURL(runtime.origin + '/rooms/' + returningRoom.room.id)
  const activeMemberships = (await call(returningGuest, '/api/rooms')).rooms
  assert.deepEqual(new Set(activeMemberships.map(room => room.id)), new Set([another.room.id, returningRoom.room.id]))
  checks.push('a guest joins another room, sees their old balance and restores the same profile')
  const safetyHost = await actor(), safetyMember = await actor()
  const safetyRoom = await call(safetyHost, '/api/rooms', 'POST', { name: 'Draft safety', displayName: 'Safety host' })
  const safetyPath = '/api/rooms/' + safetyRoom.room.id
  const safetyGuest = await call(safetyMember, '/api/invitations/join', 'POST',
    { token: safetyRoom.invitationUrl.split('#')[1], displayName: 'Safety member' })
  const safetyPage = await safetyMember.context.newPage({ viewport: { width: 390, height: 820 }, hasTouch: true, isMobile: true })
  await safetyPage.goto(runtime.origin + '/rooms/' + safetyRoom.room.id)
  const safetyDialog = safetyPage.getByRole('dialog', { name: 'Додати витрату' })
  const safetySave = safetyDialog.getByRole('button', { name: 'Зберегти витрату' })
  const safetyPosts = () => runtime.requests.filter(request => request.method === 'POST' && request.path === safetyPath + '/expenses').length
  await safetyPage.getByRole('button', { name: 'Додати витрату' }).click()
  await safetyDialog.getByLabel('Назва витрати', {exact:true}).fill('Response lost')
  await safetyDialog.getByLabel('Сума', {exact:true}).fill('12')
  const loseWriteResponse = async route => {
    const response = await route.fetch()
    assert.equal(response.status(),201)
    await route.abort()
  }
  const createEndpoint = url => url.pathname === safetyPath + '/expenses' && !url.search
  await safetyPage.route(createEndpoint, loseWriteResponse)
  await safetySave.click()
  const retrySave = safetyDialog.getByRole('button', {name:'Повторити збереження'})
  await retrySave.waitFor()
  assert.equal(await safetySave.count(),0)
  assert.equal(safetyPosts(),1)
  await safetyPage.unroute(createEndpoint, loseWriteResponse)
  await retrySave.click()
  await safetyDialog.waitFor({state:'hidden'})
  assert.equal(safetyPosts(),2)

  await safetyPage.getByRole('button', { name: 'Редагувати витрату: Response lost' }).click()
  const editDialog = safetyPage.getByRole('dialog', {name:'Редагувати витрату'})
  await editDialog.getByLabel('Сума', {exact:true}).fill('18')
  await call(safetyHost, safetyPath + '/participants', 'POST', { displayName: 'During edit' })
  await editDialog.getByRole('button', {name:'Додати до витрати'}).click()
  const editPicker = safetyPage.getByRole('dialog', {name:'Хто ділить витрату?'})
  assert.equal(await editPicker.getByRole('checkbox', {name:'During edit'}).isChecked(),false)
  await editPicker.getByRole('button', {name:'Готово'}).click()
  assert.equal(await editDialog.getByLabel('Сума', {exact:true}).inputValue(),'18')
  await editDialog.getByRole('button', {name:'Зберегти зміни'}).click()
  await editDialog.waitFor({state:'hidden'})
  assert.equal((await call(safetyHost, safetyPath + '/expenses?include=active')).expenses[0].amount,1800)
  assert.equal(safetyPosts(),2)

  await safetyPage.getByRole('button', { name: 'Додати витрату' }).click()
  await safetyDialog.getByLabel('Назва витрати', {exact:true}).fill('Draft before removal')
  const kickState = await call(safetyHost, safetyPath)
  await call(safetyHost, safetyPath + '/membership', 'POST', { action:'kick',
    actorVersion:kickState.room.membershipVersion, rosterVersion:kickState.room.rosterVersion,
    subjectId:safetyGuest.participantId, subjectVersion:kickState.participants.find(person => person.id === safetyGuest.participantId).membershipVersion })
  await safetyDialog.waitFor({state:'hidden'})
  assert.equal(safetyPosts(),2)
  checks.push('narrow viewport: a lost create response requires review, the next edit uses the live roster, and removal closes the next draft without a write')

  const expiryOwner = await actor()
  const expiring = await call(expiryOwner,'/api/rooms','POST',{name:'Expiry browser fixture',displayName:'Expiry owner'})
  const expiryId = expiring.room.id
  const expiryPage = await expiryOwner.context.newPage()
  await expiryPage.goto(runtime.origin + '/rooms/' + expiryId)
  await until(() => has(expiryPage,'Expiry browser fixture'),'expiry fixture opens')
  await until(async () => (await runtime.control(expiryId,'stats')).sockets === 1,'expiry fixture subscribed')
  await runtime.db.prepare('UPDATE rooms SET created_at=unixepoch()-86400 WHERE id=?').bind(expiryId).run()
  await runtime.control(expiryId,'repair')
  await until(async () => !await has(expiryPage,'Expiry browser fixture'),'expired room disappears after repair')
  checks.push('accelerated expiry clears the visible room')
  assert.deepEqual(errors, [], 'Unhandled browser errors')
  const result = { result: 'PASS', origin: runtime.origin, migrations: runtime.migrations, checks, settlementRefreshCosts,
    notTested: ['native two-window focus with unchanged visibility', 'native hidden-tab lifecycle', 'hosted CSP and Cloudflare quotas'] }
  if (process.argv[2]) writeFileSync(process.argv[2], JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify(result, null, 2))
  if (process.env.SPLITPARTY_MANUAL === '1') {
    const landing = await (await browser.newContext({ locale: 'uk-UA' })).newPage()
    await landing.goto(runtime.origin)
    console.log('Local manual fixture: ' + runtime.origin + '. Keep the new landing window visible (4/5).')
    console.log('In the Member window, return home and create one room. Click back into the landing window: expect 3/5 without reload.')
    console.log('Check hidden-tab WebSocket close/reopen in DevTools separately; these manual checks are not included in PASS above.')
    const prompt = createInterface({ input: process.stdin, output: process.stdout })
    try { await prompt.question('Press Enter to close the local test fixture. ') } finally { prompt.close() }
  }
} finally {
  await browser.close()
  await runtime?.close()
}
