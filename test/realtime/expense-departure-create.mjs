// Pass the previous client directory to reproduce the failure against a disposable Worker and D1.
import assert from 'node:assert/strict'
import console from 'node:console'
import { resolve } from 'node:path'
import process from 'node:process'
import { require, startRuntime } from './runtime.mjs'

const { chromium } = require(process.env.SPLITPARTY_PLAYWRIGHT_PACKAGE ?? 'playwright')
const browser = await chromium.launch({ channel: process.env.SPLITPARTY_BROWSER_CHANNEL })
const { origin, db, close } = await startRuntime(process.argv[2] ? resolve(process.argv[2]) : undefined)

async function call(context, path, data, method = 'POST') {
  const response = await context.request.fetch(origin + path, {
    method, headers: { Origin: origin }, data,
  })
  assert.ok(response.ok(), path + ' ' + response.status())
  return response.json()
}

async function draft(description) {
  const owner = await browser.newContext({ locale: 'uk-UA', viewport: { width: 320, height: 720 },
    hasTouch: true, isMobile: true, reducedMotion: 'reduce' })
  const peer = await browser.newContext()
  const third = await browser.newContext()
  const contexts = [owner, peer, third]
  await Promise.all(contexts.map(context => call(context, '/api/session')))
  const { room, invitationUrl } = await call(owner, '/api/rooms', { name: 'Departures', displayName: 'Owner' })
  const path = '/api/rooms/' + room.id
  const token = invitationUrl.split('#')[1]
  const { participantId: peerId } = await call(peer, '/api/invitations/join', { token, displayName: 'Peer' })
  const { participantId: thirdId } = await call(third, '/api/invitations/join', { token, displayName: 'Third' })

  const page = await owner.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  let posts = 0
  page.on('pageerror', error => errors.push(error.message))
  page.on('request', request => {
    if (request.method() === 'POST' && request.url() === origin + path + '/expenses') posts++
  })
  const overview = origin + path + '/expenses?include=active'
  // Wait for the catch-up read after subscribing before changing membership.
  let snapshots = 0
  const synced = page.waitForResponse(response => response.url().startsWith(overview) && ++snapshots === 2)
  await page.goto(origin + '/rooms/' + room.id)
  await (await synced).finished()
  const button = name => page.getByRole('button', { name, exact: true })
  const editor = page.getByRole('dialog', { name: 'Додати витрату' })
  const title = editor.getByLabel('Назва витрати')
  const amount = editor.getByLabel('Сума', { exact: true })
  const save = button('Зберегти витрату')
  const review = button('Переглянув розподіл')
  const preview = editor.locator('.split-preview')
  await button('Додати витрату').click()
  await title.fill(description)
  await amount.fill('900')
  await preview.getByText('300 ₴', { exact: true }).waitFor()
  assert.equal(await save.isEnabled(), true)

  async function depart(action, subjectId = peerId) {
    const actor = action === 'leave' ? peer : owner
    const { room, participants } = await call(actor, path, undefined, 'GET')
    await call(actor, path + '/membership', {
      action, actorVersion: room.membershipVersion, rosterVersion: room.rosterVersion,
      ...(action === 'kick' && { subjectId, subjectVersion: participants.find(person => person.id === subjectId).membershipVersion }),
    })
  }

  async function blocked() {
    assert.equal(await save.isDisabled(), true, description + ' must block Save')
    assert.ok(await editor.evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth + 1), 'narrow dialog must fit')
    await title.press('Enter')
    assert.equal(await amount.evaluate(input => input === input.ownerDocument.activeElement), true)
    // Exercise the form guard even when a browser submission bypasses the disabled button.
    await save.evaluate(button => button.form.requestSubmit(button))
    assert.equal(posts, 0)
  }

  async function commit(payerId = room.participantId, consumerIds = [room.participantId, thirdId]) {
    assert.equal(await title.inputValue(), description)
    assert.equal(await amount.inputValue(), '900')
    assert.equal(await save.isEnabled(), true)
    assert.equal(posts, 0)
    await save.press('Enter')
    await editor.waitFor({ state: 'hidden' })
    const portion = consumerIds.length === 2 ? 'По 450 ₴' : 'По 900 ₴'
    await page.locator('.expense-card').getByText(portion, { exact: true }).waitFor()
    assert.equal(posts, 1)
    const { results } = await db.prepare(`SELECT description, amount, payer_id, consumer_ids, allocation_policy
      FROM expenses WHERE room_id = ?`).bind(room.id).all()
    assert.deepEqual(results, [{ description, amount: 90000, payer_id: payerId,
      consumer_ids: JSON.stringify(consumerIds.sort()), allocation_policy: 'payer_remainder_v1' }])
    assert.deepEqual(errors, [])
    await Promise.all(contexts.map(context => context.close()))
    console.log('PASS', description)
  }

  async function restorePeer() {
    const { participants, room } = await call(owner, path, undefined, 'GET')
    await call(peer, '/api/invitations/restore', { roomId: room.id, rosterVersion: room.rosterVersion,
      membershipVersion: participants.find(person => person.id === peerId).membershipVersion })
    await active(3)
  }

  const active = count => page.locator(`button[aria-label^="Люди, ${count} "]`).waitFor()
  const chooseConsumers = button('Додати до витрати')
  const choosePayer = button('Змінити платника')
  const done = button('Готово')
  const radio = name => page.getByRole('radio', { name })
  const checkbox = name => page.getByRole('checkbox', { name })
  const notice = page.getByRole('dialog').last().locator('p[role="status"]').filter({ hasText: 'Peer' })
  return { page, editor, button, depart, review, blocked, commit, preview, thirdId, ownerId: room.participantId,
    restorePeer, active, chooseConsumers, choosePayer, done, radio, checkbox, notice, overview }
}

try {
  const consumer = await draft('Consumer / leave')
  await consumer.depart('leave')
  await consumer.active(2)
  await consumer.blocked()
  assert.equal(await consumer.editor.locator('.consumer-count').innerText(), 'Обрано: 2 з 2')
  await consumer.notice.waitFor()
  await consumer.preview.getByText('450 ₴', { exact: true }).waitFor()
  await consumer.chooseConsumers.click()
  assert.equal(await consumer.checkbox('Peer').count(), 0)
  await consumer.done.click()
  await consumer.blocked()
  await consumer.review.click()
  await consumer.commit()

  const payer = await draft('Payer only / kick')
  await payer.button('Прибрати з витрати: Peer').click()
  await payer.choosePayer.click()
  await payer.radio('Peer').check()
  await payer.depart('kick')
  await payer.active(2)
  await payer.page.locator('.sheet-picker').getByRole('status').filter({ hasText: 'Обери нового платника.' }).waitFor()
  assert.equal(await payer.radio('Peer').count(), 0)
  assert.equal(await payer.page.getByRole('radio', { checked: true }).count(), 0)
  await payer.done.click()
  await payer.notice.waitFor()
  await payer.blocked()
  assert.equal(await payer.review.count(), 0)
  await payer.choosePayer.click()
  await payer.radio('Third').check()
  await payer.done.click()
  await payer.commit(payer.thirdId)

  const both = await draft('Payer and consumer / leave')
  await both.choosePayer.click()
  await both.radio('Peer').check()
  await both.done.click()
  await both.depart('leave')
  await both.active(2)
  await both.blocked()
  assert.equal(await both.review.isDisabled(), true)
  await both.restorePeer()
  await both.chooseConsumers.click()
  assert.equal(await both.checkbox('Peer').isChecked(), false)
  await both.done.click()
  await both.blocked()
  await both.choosePayer.click()
  assert.equal(await both.page.getByRole('radio', { checked: true }).count(), 0)
  await both.radio('Third').check()
  await both.done.click()
  await both.preview.getByText('450 ₴', { exact: true }).waitFor()
  await both.blocked()
  await both.review.click()
  await both.commit(both.thirdId)

  const last = await draft('Last consumer / kick')
  await last.button('Прибрати з витрати: Я').click()
  await last.button('Прибрати з витрати: Third').click()
  await last.chooseConsumers.click()
  await last.depart('kick')
  await last.active(2)
  await last.page.locator('.sheet-picker').getByRole('status').filter({ hasText: 'Перевір оновлений розподіл.' }).waitFor()
  assert.equal(await last.checkbox('Peer').count(), 0)
  await last.done.click()
  await last.notice.waitFor()
  await last.blocked()
  await last.editor.getByRole('alert').filter({ hasText: 'Вибери хоча б одну людину' }).waitFor()
  assert.equal(await last.review.isDisabled(), true)
  await last.chooseConsumers.click()
  await last.checkbox('Third').check()
  await last.done.click()
  await last.blocked()
  await last.review.click()
  await last.commit(last.ownerId, [last.thirdId])

  const repeated = await draft('Failed read and consecutive departures')
  const release = Promise.withResolvers()
  let reads = 0
  await repeated.page.route(repeated.overview + '*', async route => {
    if (++reads === 1) return route.abort()
    await release.promise
    return route.continue()
  })
  try {
    const retry = repeated.page.waitForRequest(request => request.url().startsWith(repeated.overview) && reads === 1)
    await repeated.depart('leave')
    await retry
    await repeated.preview.getByText('300 ₴', { exact: true }).waitFor()
    assert.equal(await repeated.review.count(), 0)
  } finally { release.resolve() }
  await repeated.active(2)
  await repeated.blocked()
  await repeated.restorePeer()
  await repeated.chooseConsumers.click()
  await repeated.checkbox('Peer').check()
  await repeated.done.click()
  await repeated.preview.getByText('300 ₴', { exact: true }).waitFor()
  await repeated.depart('leave')
  await repeated.active(2)
  assert.equal((await repeated.notice.innerText()).match(/Peer/g)?.length, 1)
  await repeated.review.click()
  await repeated.depart('kick', repeated.thirdId)
  await repeated.active(1)
  await repeated.editor.getByRole('status').filter({ hasText: 'Third' }).waitFor()
  await repeated.blocked()
  await repeated.review.click()
  await repeated.commit(repeated.ownerId, [repeated.ownerId])
} finally {
  await browser.close()
  await close()
}
