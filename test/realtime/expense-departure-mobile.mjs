// Build with VITE_LANGUAGE_PREVIEW=1. Optionally pass a baseline client directory.
import assert from 'node:assert/strict'
import console from 'node:console'
import { resolve } from 'node:path'
import process from 'node:process'
import { require, startRuntime } from './runtime.mjs'

const { chromium } = require(process.env.SPLITPARTY_PLAYWRIGHT_PACKAGE ?? 'playwright')
const browser = await chromium.launch({ channel: process.env.SPLITPARTY_BROWSER_CHANNEL })
const runtime = await startRuntime(process.argv[2] ? resolve(process.argv[2]) : undefined)
const { origin, db } = runtime

async function call(context, path, data, method = 'POST') {
  const response = await context.request.fetch(origin + path, { method, headers: { Origin: origin }, data })
  assert.ok(response.ok(), path + ' ' + response.status())
  return response.json()
}

// Playwright's tap can scroll a clipped element into view even in an overflow:hidden sheet.
async function assertReachable(locator, label) {
  const reachable = await locator.evaluate(element => {
    const rect = element.getBoundingClientRect()
    const hit = element.ownerDocument.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
    return rect.height >= 44 && element.contains(hit)
  })
  assert.ok(reachable, label + ' must have a visible, tappable target before auto-scrolling')
}

async function check(mode) {
  const en = mode === 'consumers'
  const owner = await browser.newContext({ locale: en ? 'en-US' : 'uk-UA', viewport: { width: 320, height: 568 },
    isMobile: true, hasTouch: true, reducedMotion: 'reduce' })
  const peers = await Promise.all(Array.from({ length: 5 }, () => browser.newContext()))
  const contexts = [owner, ...peers]
  await Promise.all(contexts.map(context => call(context, '/api/session')))
  const { room, invitationUrl } = await call(owner, '/api/rooms', { name: 'Departures', displayName: 'Owner' })
  const path = '/api/rooms/' + room.id
  const names = peers.map((_, i) => en && i === 0 ? 'A'.repeat(76) :
    'Константинопольський Великомихайлівський Олександрівський Олександрівський ' + i)
  for (const [i, peer] of peers.entries()) {
    await call(peer, '/api/invitations/join', { token: invitationUrl.split('#')[1], displayName: names[i] })
  }

  const page = await owner.newPage()
  page.setDefaultTimeout(8000)
  const button = name => page.getByRole('button', { name, exact: true })
  const payer = button(en ? 'Change payer' : 'Змінити платника')
  const consumers = button(en ? 'Choose people' : 'Додати до витрати')
  const done = button(en ? 'Done' : 'Готово')
  const review = button(en ? 'I’ve reviewed the split' : 'Переглянув розподіл')
  const save = button(en ? 'Save expense' : 'Зберегти витрату')
  const picker = page.locator('.sheet-picker')
  const editor = page.locator('.sheet-expense')
  let reads = 0
  const subscribed = page.waitForResponse(response =>
    response.url().startsWith(origin + path + '/expenses?include=active') && ++reads === 2)
  await page.goto(origin + '/rooms/' + room.id)
  await subscribed
  await button(en ? 'Add an expense' : 'Додати витрату').tap()
  await editor.getByLabel(en ? 'Expense name' : 'Назва витрати').fill('Lunch')
  await editor.getByLabel(en ? 'Amount' : 'Сума', { exact: true }).fill('900')
  await payer.tap()
  await picker.getByRole('radio', { name: names[0] }).check()
  if (mode === 'consumers') {
    await done.tap()
    await consumers.tap()
  }
  for (const peer of peers) {
    const { room: current } = await call(peer, path, undefined, 'GET')
    await call(peer, path + '/membership', { action: 'leave', actorVersion: current.membershipVersion,
      rosterVersion: current.rosterVersion })
  }
  await page.locator(en ? 'button[aria-label^="People, 1 "]' : 'button[aria-label^="Люди, 1 "]').waitFor()
  await picker.evaluate(el => el.ownerDocument.fonts.ready)
  const writes = () => runtime.requests.filter(r => r.method === 'POST' && r.path === path + '/expenses')
  for (const phase of ['open', 'reopened']) {
    const summary = picker.locator('p[role="status"]')
    const hint = await summary.innerText()
    assert.ok(hint.includes(en ? 'Choose a new payer.' : 'Обери нового платника.'))
    assert.ok(hint.includes(en ? 'Review the updated split.' : 'Перевір оновлений розподіл.'))
    const choice = picker.locator('.choice')
    assert.equal(await choice.count(), 1)
    await assertReachable(choice, mode + ' ' + phase)
    await assertReachable(done, 'Done')
    assert.ok(await picker.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
    if (phase === 'reopened') {
      await choice.tap()
      if (mode === 'consumers') {
        assert.equal(await choice.locator('input').isChecked(), false)
        await choice.tap()
      }
      assert.ok(await choice.locator('input').isChecked())
    }
    await done.tap()
    await picker.waitFor({ state: 'hidden' })
    if (phase === 'open') {
      assert.ok(await editor.evaluate(el => el.scrollWidth <= el.clientWidth + 1))
      const details = await editor.innerText()
      for (const name of names) assert.ok(details.includes(name))
      assert.ok(await review.isDisabled() && await save.isDisabled())
      await (mode === 'payer' ? payer : consumers).tap()
    }
  }
  if (mode === 'consumers') {
    await payer.tap()
    await picker.locator('.choice').tap()
    await done.tap()
  }
  assert.equal(await editor.locator('.consumer-count').innerText(), en ? 'Selected: 1 of 1' : 'Обрано: 1 з 1')
  assert.ok(await save.isDisabled())
  await review.tap()
  assert.ok(await save.isEnabled())
  assert.equal(writes().length, 0)
  await save.tap()
  await editor.waitFor({ state: 'hidden' })
  assert.equal(writes().length, 1)
  const { results } = await db.prepare('SELECT amount, payer_id, consumer_ids FROM expenses WHERE room_id=?').bind(room.id).all()
  assert.deepEqual(results, [{ amount: 90000, payer_id: room.participantId, consumer_ids: JSON.stringify([room.participantId]) }])
  await Promise.all(contexts.map(context => context.close()))
  console.log('PASS 320×568', mode, 'open and reopened, one saved expense')
}

try {
  for (const mode of ['payer', 'consumers']) await check(mode)
} finally {
  await browser.close()
  await runtime.close()
}
