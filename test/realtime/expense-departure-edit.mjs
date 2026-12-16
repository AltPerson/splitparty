// Run against a built client, optionally passing the previous build as the first argument.
import assert from 'node:assert/strict'
import console from 'node:console'
import { resolve } from 'node:path'
import process from 'node:process'
import { require, startRuntime } from './runtime.mjs'
import { financeHeaders } from '../visual/finance.mjs'

const { chromium } = require(process.env.SPLITPARTY_PLAYWRIGHT_PACKAGE ?? 'playwright')
const browser = await chromium.launch({ channel: process.env.SPLITPARTY_BROWSER_CHANNEL })

async function api(origin, actor, path, data, method = 'POST') {
  const headers = await financeHeaders(actor, origin, path, method)
  const response = await actor.request.fetch(origin + path, { method, headers, data })
  assert.ok(response.ok(), method + ' ' + path + ': ' + response.status() + ' ' + await response.text())
  return response.json()
}

async function check(scenario, { origin, db }) {
  const conflict = scenario.startsWith('conflict')
  const failedRefresh = scenario === 'conflict-refresh'
  const author = await browser.newContext({ locale: 'uk-UA', reducedMotion: 'reduce', viewport: { width: 390, height: 844 } })
  const peer = await browser.newContext()
  await Promise.all([author, peer].map(actor => api(origin, actor, '/api/session')))
  const { room, invitationUrl } = await api(origin, author, '/api/rooms', { name: 'Departure', displayName: 'Author' })
  const { participantId: other } = await api(origin, peer, '/api/invitations/join', {
    token: invitationUrl.split('#')[1], displayName: 'Peer',
  })
  const root = '/api/rooms/' + room.id
  const me = room.participantId
  const consumerOnly = { payerId: me, consumerIds: [me, other].sort() }
  const payerOnly = { payerId: other, consumerIds: [me] }
  const both = { payerId: other, consumerIds: consumerOnly.consumerIds }
  const saved = scenario === 'consumer' ? consumerOnly : scenario === 'payer' ? payerOnly : both
  const fields = { description: 'Lunch', amount: 1200, ...saved }
  const { expense } = await api(origin, author, root + '/expenses', fields)
  const path = root + '/expenses/' + expense.id
  const page = await author.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  const attempts = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', request => {
    if (request.method() === 'PATCH') attempts.push(request.postDataJSON())
  })
  const button = name => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog', { name: 'Редагувати витрату' })
  const save = button('Зберегти зміни')
  const review = button('Переглянув розподіл')
  const choosePayer = button('Змінити платника')
  const chooseConsumers = button('Додати до витрати')
  const done = button('Готово')
  const patch = async (submit, status) => {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === origin + path && r.request().method() === 'PATCH'),
      submit.click(),
    ])
    assert.equal(response.status(), status)
    return response.json()
  }

  await page.goto(origin + '/rooms/' + room.id)
  await button('Редагувати витрату: Lunch').click()
  await dialog.getByLabel('Сума', { exact: true }).fill('24')
  await dialog.getByLabel('Назва витрати').fill('My changes')
  let expected = saved
  if (scenario === 'consumer' || scenario === 'deselected') {
    await choosePayer.click()
    await page.getByRole('radio', { name: scenario === 'consumer' ? 'Peer' : 'Я', exact: true }).check()
    await done.click()
  }
  if (scenario === 'payer') {
    await chooseConsumers.click()
    await page.getByRole('checkbox', { name: 'Peer' }).check()
    await done.click()
  }
  if (scenario === 'deselected') {
    await button('Прибрати з витрати: Peer').click()
    expected = { payerId: me, consumerIds: [me] }
  }
  if (conflict) {
    // Simulate another tab dropping the consumer role. Observe revision 2 behind the editor.
    await api(origin, author, path, { ...fields, ...payerOnly, description: 'Other edit', expectedRevision: 1 }, 'PATCH')
    await page.getByText('Other edit', { exact: true }).waitFor()
    expected = payerOnly
  }

  const { room: leaving } = await api(origin, peer, root, undefined, 'GET')
  await api(origin, peer, root + '/membership', {
    action: 'leave', actorVersion: leaving.membershipVersion, rosterVersion: leaving.rosterVersion,
  })
  await page.locator('button[aria-label^="Люди, 1 людина"]').waitFor()
  assert.deepEqual(attempts, [])
  // A departed participant still counts while their saved consumer role is selected.
  const count = dialog.locator('.consumer-count')
  const keepsConsumer = scenario !== 'payer' && scenario !== 'deselected'
  assert.equal(await count.innerText(), keepsConsumer ? 'Обрано: 2 з 2' : 'Обрано: 1 з 1')
  if (scenario === 'consumer') {
    assert.ok(await save.isDisabled(), 'A new payer must be chosen')
    await choosePayer.click()
    assert.equal(await page.getByRole('radio', { checked: true }).count(), 0)
    assert.equal(await page.getByRole('radio', { name: /Peer/ }).count(), 0)
    await page.getByRole('radio', { name: 'Я', exact: true }).check()
    await done.click()
  }
  if (conflict) {
    assert.equal(await review.count(), 0)
    const overview = origin + root + '/expenses?include=active*'
    if (failedRefresh) await page.route(overview, route => route.fulfill({ status: 503, body: 'Unavailable' }))
    const stale = await patch(save, 409)
    assert.equal(stale.error.code, 'stale_expense_revision')
    assert.deepEqual(attempts[0], { ...both, description: 'My changes', amount: 2400, expectedRevision: 1 })
    await dialog.getByText('Other edit', { exact: true }).waitFor()
    assert.ok(await save.isDisabled())
    assert.equal(await review.count(), 0, 'Reading the conflict does not acknowledge it')
    await button('Переглянув зміни').click()
    if (failedRefresh) {
      assert.ok(await save.isDisabled(), 'A failed roster read cannot validate the departed role')
      assert.equal(await review.count(), 0)
      assert.equal(attempts.length, 1)
      await page.unroute(overview)
      await button('Оновити список людей').click()
      await review.waitFor()
    }
  }
  if (scenario === 'payer' || conflict) {
    assert.ok(await save.isDisabled(), 'The removed consumer requires split review')
    assert.equal(await count.innerText(), 'Обрано: 1 з 1')
    await save.evaluate(button => button.form.requestSubmit(button))
    await chooseConsumers.click()
    assert.equal(await page.getByRole('checkbox', { name: /Peer/ }).count(), 0)
    await done.click()
    assert.ok(await save.isDisabled())
    await review.click()
  }
  assert.equal(await review.count(), 0)
  assert.ok(await save.isEnabled())
  const revision = conflict ? 2 : 1
  assert.equal(attempts.length, conflict ? 1 : 0)
  const { error } = await patch(save, 409)
  assert.equal(error.code, 'departed_expense_impact')
  assert.equal(error.impact[0].participantId, other)
  const draft = { ...expected, description: 'My changes', amount: 2400, expectedRevision: revision }
  assert.deepEqual(attempts.at(-1), draft)
  await patch(button('Підтвердити зміни'), 200)
  await dialog.waitFor({ state: 'hidden' })
  assert.deepEqual(attempts.map(attempt => attempt.expectedRevision), conflict ? [1, 2, 2] : [1, 1])
  assert.deepEqual(attempts.at(-1), { ...draft, impactDigest: error.impactDigest })
  const { results } = await db.prepare(`SELECT id, revision, description, amount, payer_id, consumer_ids
    FROM expenses WHERE room_id = ?`).bind(room.id).all()
  assert.deepEqual(results, [{ id: expense.id, revision: revision + 1, description: draft.description, amount: draft.amount,
    payer_id: expected.payerId, consumer_ids: JSON.stringify(expected.consumerIds) }])
  assert.deepEqual(errors, [])
  await author.close()
  await peer.close()
  console.log('PASS edit after departure:', scenario)
}

try {
  for (const scenario of ['conflict-refresh', 'consumer', 'payer', 'both', 'deselected', 'conflict']) {
    const runtime = await startRuntime(process.argv[2] ? resolve(process.argv[2]) : undefined)
    try { await check(scenario, runtime) }
    finally { await runtime.close() }
  }
} finally {
  await browser.close()
}
