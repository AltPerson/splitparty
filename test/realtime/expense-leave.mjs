// Build with VITE_LANGUAGE_PREVIEW=1. Run against a disposable local Worker/D1/DO.
import assert from 'node:assert/strict'
import console from 'node:console'
import process from 'node:process'
import { setTimeout as pause } from 'node:timers/promises'
import { startRuntime, require } from './runtime.mjs'

const { chromium } = require(process.env.SPLITPARTY_PLAYWRIGHT_PACKAGE ?? 'playwright')
const browser = await chromium.launch({ channel: process.env.SPLITPARTY_BROWSER_CHANNEL })
const runtime = await startRuntime()
const { origin, db } = runtime
const release = Promise.withResolvers()

try {
  const owner = await browser.newContext()
  const guest = await browser.newContext({ locale: 'en-US', reducedMotion: 'reduce', viewport: { width: 390, height: 844 } })
  const post = async (context, path, data, status = 201) => {
    const response = await context.request.post(origin + path, { headers: { Origin: origin }, data })
    assert.equal(response.status(), status)
    return response.json()
  }
  await post(owner, '/api/session')
  await post(guest, '/api/session')
  const { room, invitationUrl } = await post(owner, '/api/rooms', { name: 'Departure', displayName: 'Owner' })
  await post(guest, '/api/invitations/join', { token: invitationUrl.split('#')[1], displayName: 'Peer' })
  const page = await guest.newPage()
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const path = '/api/rooms/' + room.id
  const button = name => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const committed = Promise.withResolvers()
  await page.route(origin + path + '/membership', async route => {
    const response = await route.fetch()
    committed.resolve({ status: response.status(), version: route.request().postDataJSON().actorVersion })
    await release.promise
    return route.fulfill({ response })
  })
  const attempts = []
  await page.route(origin + path + '/expenses', async route => {
    const request = route.request()
    if (request.method() !== 'POST') return route.continue()
    const response = await route.fetch()
    const headers = request.headers()
    attempts.push({ key: headers['idempotency-key'], version: Number(headers['x-membership-version']),
      roster: headers['x-roster-version'], body: request.postData(), status: response.status() })
    if (attempts.length === 1) return route.abort()
    return route.fulfill({ response })
  })

  await page.goto(origin)
  await page.getByRole('link', { name: 'Enter room: Departure' }).click()
  await button('Leave').click()
  await dialog.getByRole('button', { name: 'Leave', exact: true }).click()
  const leave = await Promise.race([committed.promise, pause(8000, undefined, { ref: false })])
  assert.ok(leave, 'leave request did not commit')
  assert.equal(leave.status, 200)
  // Keep the original document alive while unmounting the departing room.
  await page.goBack()
  await page.goto(origin + '/#return-' + room.id)
  await button('Return as Peer').click()
  await button('Add an expense').click()
  await dialog.getByLabel('Expense name', { exact: true }).fill('Coffee')
  await dialog.getByLabel('Amount', { exact: true }).fill('15')
  await button('Save expense').press('Enter')
  await button('Retry save').waitFor()
  assert.equal(attempts[0].status, 201)
  assert.ok(attempts[0].version > leave.version)
  assert.ok(attempts[0].key)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })

  const finalRead = page.waitForResponse(response => response.url().startsWith(origin + path + '/calculations'))
  release.resolve()
  const finance = await finalRead
  assert.equal(finance.status(), 200)
  await finance.finished()
  // A stale callback must leave the new room query subscribed to live updates.
  await post(owner, path + '/rename', { name: 'Returned', actorVersion: room.membershipVersion, nameRevision: room.nameRevision }, 200)
  await page.getByRole('heading', { name: 'Returned', exact: true }).waitFor()
  await button('Check expense save').waitFor()
  await page.reload()
  await button('Check expense save').press('Enter')
  await button('Retry save').waitFor()
  assert.equal(attempts.length, 1)
  await button('Retry save').press('Enter')
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(attempts.length, 2)
  assert.deepEqual(attempts[1], { ...attempts[0], status: 200 })
  const totals = await db.prepare(`SELECT expense_additions, count(*) AS purchases, sum(amount) AS amount
    FROM rooms JOIN expenses ON expenses.room_id=rooms.id WHERE rooms.id=? GROUP BY rooms.id`).bind(room.id).first()
  assert.deepEqual(totals, { expense_additions: 1, purchases: 1, amount: 1500 })
  assert.deepEqual(errors, [])
  console.log('PASS delayed leave after rejoin preserves the new purchase across reload and retry')
} finally {
  release.resolve()
  await browser.close()
  await runtime.close()
}
