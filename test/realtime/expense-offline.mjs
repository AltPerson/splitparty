// Build with VITE_LANGUAGE_PREVIEW=1. Use a fresh guest, room and browser context for each scenario.
import assert from 'node:assert/strict'
import console from 'node:console'
import process from 'node:process'
import { setTimeout as wait } from 'node:timers/promises'
import { require, startRuntime } from './runtime.mjs'
import { financeHeaders } from '../visual/finance.mjs'

const { chromium } = require(process.env.SPLITPARTY_PLAYWRIGHT_PACKAGE ?? 'playwright')
const browser = await chromium.launch({ channel: process.env.SPLITPARTY_BROWSER_CHANNEL })

async function check(runtime, scenario) {
  const { origin, db } = runtime
  const context = await browser.newContext({ locale: 'en-US', reducedMotion: 'reduce' })
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  page.setDefaultTimeout(10_000)
  const api = async (path, data, method = 'POST') => {
    const headers = await financeHeaders(page, origin, path, method)
    const response = await page.request.fetch(origin + path, { method, headers, data })
    assert.equal(response.status(), method === 'POST' ? 201 : 200)
    return response.json()
  }
  const button = name => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const amount = dialog.getByLabel('Amount', { exact: true })
  const offline = async value => {
    await context.setOffline(value)
    await page.waitForFunction(value => globalThis.navigator.onLine !== value, value)
  }
  const release = Promise.withResolvers()
  const sync = Promise.withResolvers()
  const retryBody = Promise.withResolvers()
  try {
    await api('/api/session')
    const { room } = await api('/api/rooms', { name: 'Offline', displayName: 'Author' })
    const root = '/api/rooms/' + room.id
    const { id } = await api(root + '/participants', { displayName: 'Peer' })
    const list = root + '/expenses'
    const fields = { description: 'Lunch', amount: 1200, payerId: room.participantId, consumerIds: [room.participantId, id] }
    const { expense } = await api(list, fields)
    const path = list + '/' + expense.id
    const url = origin + path
    const row = () => db.prepare(`SELECT expenses.revision, expenses.amount, expenses.deleted_at IS NOT NULL AS deleted, expense_edits, sync_revision
      FROM expenses JOIN rooms ON expenses.room_id = rooms.id WHERE expenses.id = ?`).bind(expense.id).first()
    const initial = await row()
    const card = ['card', 'deleted', 'confirmed-delete'].includes(scenario)
    const removing = card || scenario === 'nested'
    const submit = button(removing ? 'Confirm deletion' : 'Save changes')
    const edit = button('Edit expense: Lunch')
    await page.routeWebSocket('**/live', () => {})
    // A fresh tab can report offline without an offline event or any loss of transport.
    if (scenario.startsWith('false-offline')) await page.addInitScript(() => {
      Object.defineProperty(globalThis.navigator, 'onLine', { value: false })
    })
    await page.goto(origin + '/rooms/' + room.id)
    await (card ? button('Delete expense: Lunch') : edit).click()
    if (scenario === 'nested') await button('Delete expense').click()
    if (!removing) await amount.fill('17')
    const requests = []
    page.on('request', request => {
      if (request.url().startsWith(origin + list)) requests.push(request)
    })
    const revisions = () => requests.filter(r => r.method() !== 'GET').map(r => r.postDataJSON().expectedRevision)
    const changed = { ...initial, revision: 2, amount: 1700, expense_edits: 1, sync_revision: initial.sync_revision + 1 }
    const deleted = { ...initial, revision: 2, deleted: 1, sync_revision: initial.sync_revision + 1 }
    const active = origin + list + '?include=active*'
    const ack = button('I’ve reviewed the changes')
    if (scenario === 'false-offline' || scenario === 'false-offline-retry') {
      await api(path, { ...fields, description: 'Updated lunch', amount: 1900, expectedRevision: 1 }, 'PATCH')
      const retry = scenario === 'false-offline-retry'
      if (retry) await page.route(url, route => route.request().method() === 'GET' ? route.abort() : route.continue(), { times: 2 })
      const conflict = page.waitForResponse(r => r.url() === url && r.request().method() === 'PATCH')
      await submit.click()
      assert.equal((await conflict).status(), 409)
      if (retry) await button('Refresh to review').click()
      await ack.waitFor()
      await dialog.getByText('Updated lunch', { exact: true }).waitFor()
      assert.equal(await page.evaluate(() => globalThis.navigator.onLine), false)
      assert.equal(await amount.inputValue(), '17')
      assert.ok(await submit.isDisabled() && await button('Delete expense').isDisabled())
      assert.equal(requests.filter(r => r.url() === url && r.method() === 'GET').length, retry ? 2 : 1)
      assert.deepEqual(revisions(), [1])
      await ack.click()
      assert.ok(await submit.isEnabled())
      await submit.click()
      await dialog.waitFor({ state: 'hidden' })
      assert.deepEqual(revisions(), [1, 2])
      assert.deepEqual(await row(), { ...changed, revision: 3, expense_edits: 2, sync_revision: initial.sync_revision + 2 })
    } else if (scenario === 'remount') {
      // Simulate a changed membership generation while a review denial is in flight.
      await api(path, { ...fields, amount: 1700, expectedRevision: 1 }, 'PATCH')
      const held = page.waitForRequest(request => request.url() === url && request.method() === 'GET')
      await page.route(url, async route => {
        if (route.request().method() !== 'GET') return route.continue()
        await release.promise
        await route.fulfill({ status: 401, json: { error: { code: 'session_required' } } })
      })
      await submit.click()
      await held
      await page.route(active, async route => {
        const response = await route.fetch({ url: origin + list + '?include=active' })
        const snapshot = await response.json()
        snapshot.details.room.membershipVersion++
        await route.fulfill({ response, json: snapshot })
      })
      await page.evaluate(() => {
        for (const state of ['hidden', 'visible']) {
          Object.defineProperty(globalThis.document, 'visibilityState', { configurable: true, value: state })
          globalThis.document.dispatchEvent(new globalThis.Event('visibilitychange', { bubbles: true }))
        }
        Reflect.deleteProperty(globalThis.document, 'visibilityState')
      })
      await dialog.waitFor({ state: 'hidden' })
      await edit.click()
      await amount.fill('24')
      release.resolve()
      await wait(400)
      assert.equal(await amount.inputValue(), '24')
      assert.deepEqual(revisions(), [1])
    } else if (['confirmed', 'confirmed-delete', 'false-offline-confirmed'].includes(scenario)) {
      // A valid receipt without an embedded overview needs a follow-up list read.
      await page.route(url, async route => {
        const response = await route.fetch()
        assert.equal(response.status(), 200)
        await route.fulfill({ response, json: { expense: (await response.json()).expense } })
      }, { times: 1 })
      const reachable = scenario === 'false-offline-confirmed'
      if (!reachable) await page.route(active, async route => {
        await offline(true)
        await route.abort()
      }, { times: 1 })
      await submit.click()
      await dialog.waitFor({ state: 'hidden' })
      const warning = removing ? 'Expense deleted, but the list did not refresh.' : 'Expense saved, but the list did not refresh.'
      const retry = button('Refresh room')
      if (reachable) {
        assert.equal(await page.evaluate(() => globalThis.navigator.onLine), false)
        const refresh = requests.find(r => r.method() === 'GET' && r.url().startsWith(origin + list + '?include=active'))
        assert.ok(refresh, 'A false browser hint must not suppress the list read')
        assert.equal((await refresh.response()).status(), 200)
        assert.equal(await retry.count(), 0)
        assert.equal(await page.getByText(warning).count(), 0)
      } else {
        await page.locator('main').getByText(warning).waitFor()
        await retry.click()
        await offline(false)
        await retry.click()
        await retry.waitFor({ state: 'hidden' })
      }
      assert.deepEqual(revisions(), [1])
      assert.deepEqual(await row(), removing ? deleted : changed)
    } else if (scenario === 'deleted' || scenario === 'edit-deleted') {
      await api(path, { expectedRevision: 1 }, 'DELETE')
      await submit.click()
      const toast = page.locator('.notification[data-tone=' + (card ? 'info' : 'warning') + ']')
      await toast.getByText(card ? 'This expense has already been deleted.' :
        'This expense has already been deleted. Changes cannot be saved.', { exact: true }).waitFor()
      assert.equal(await dialog.count(), 0)
      await edit.waitFor({ state: 'hidden' })
      assert.deepEqual(await row(), deleted)
      assert.deepEqual(revisions(), [1])
    } else if (['server', 'protocol', 'invalid'].includes(scenario)) {
      // An HTTP error with the same code is not a transport failure.
      await page.route(url, async route => {
        if (scenario === 'server') return route.fulfill({ status: 503, json: { error: { code: 'network_failure' } } })
        const headers = scenario === 'invalid' ? await financeHeaders(page, origin, path, 'PATCH') : {}
        await route.fulfill({ status: 200, headers, json: {} })
      }, { times: 1 })
      await submit.click()
      await ack.waitFor()
      assert.ok(await submit.isDisabled() && await button('Delete expense').isDisabled())
      assert.deepEqual(revisions(), [1])
      assert.deepEqual(await row(), initial)
    } else if (scenario === 'review' || scenario === 'retry-read') {
      // A matching value is still a different revision. Hold its review read past dismissal.
      await api(path, { ...fields, amount: 1700, expectedRevision: 1 }, 'PATCH')
      await page.route(url, async route => {
        if (route.request().method() !== 'GET') return route.continue()
        const response = await route.fetch()
        await offline(true)
        if (scenario === 'retry-read') return route.abort()
        await release.promise
        await route.fulfill({ response })
      }, { times: 2 })
      await submit.click()
      const retry = button('Refresh to review')
      await retry.waitFor()
      assert.ok(await submit.isDisabled() && await button('Delete expense').isDisabled())
      await retry.click()
      await dialog.getByRole('alert').filter({ hasText: 'Could not check' }).waitFor()
      if (scenario === 'retry-read') {
        await offline(false)
        await retry.click()
        await ack.waitFor()
        assert.ok(await submit.isDisabled())
        await ack.click()
        assert.ok(await submit.isEnabled())
      } else {
        await page.keyboard.press('Escape')
        await dialog.waitFor({ state: 'hidden' })
        await offline(false)
        await edit.click()
        await amount.fill('23')
        release.resolve()
        await wait(400)
        assert.equal(await amount.inputValue(), '23')
        assert.equal(await retry.count(), 0)
      }
      assert.deepEqual(revisions(), [1])
      assert.deepEqual(await row(), changed)
    } else {
      const committed = scenario === 'nested' || scenario === 'matching'
      await page.route(url, async route => {
        if (committed) assert.equal((await route.fetch()).status(), 200)
        await offline(true)
        await release.promise
        await route.abort()
      }, { times: 1 })
      await submit.click()
      await page.waitForFunction(() => !globalThis.navigator.onLine)
      await page.keyboard.press('Escape')
      assert.ok(await submit.isDisabled())
      // Leave the edit pending until the real 15 s API timeout fires.
      if (scenario !== 'timeout') release.resolve()
      const message = removing ? 'Could not confirm deletion' : 'Could not confirm the save'
      await dialog.getByRole('alert').filter({ hasText: message }).waitFor({ timeout: 20_000 })
      release.resolve()
      assert.ok(await submit.isEnabled())
      if (scenario === 'card') {
        await wait(20_000)
        assert.ok(await submit.isEnabled())
        await page.keyboard.press('Escape')
        await dialog.waitFor({ state: 'hidden' })
        await button('Delete expense: Lunch').click()
      }
      assert.equal(await page.evaluate(() => globalThis.navigator.onLine), false)
      assert.equal(requests.length, 1)
      assert.deepEqual(await row(), committed ? (removing ? deleted : changed) : initial)
      if (!removing) {
        assert.equal(await amount.inputValue(), '17')
        await amount.fill('18')
        await amount.fill('17')
      }
      // Keep the passive sync behind the manual retry so the Worker answers directly.
      if (removing && committed) await page.route(active, async route => {
        await sync.promise
        await route.continue()
      }, { times: 1 })
      await offline(false)
      await wait(350)
      assert.deepEqual(revisions(), [1])
      if (scenario === 'nested') runtime.holdNextBody({ method: 'DELETE', path, status: 409 }, retryBody.promise)
      const reply = page.waitForResponse(r => r.url() === url && r.request().method() !== 'GET')
      await submit.click()
      const response = await reply
      sync.resolve()
      assert.equal(response.status(), committed ? 409 : 200)
      if (scenario === 'matching') {
        await ack.waitFor()
        assert.ok(await submit.isDisabled() && await button('Delete expense').isDisabled())
        await ack.click()
        assert.ok(await submit.isEnabled())
      } else if (scenario === 'nested') {
        const editor = page.getByRole('dialog', { name: 'Edit expense', exact: true })
        const confirmation = page.getByRole('dialog', { name: 'Delete expense?', exact: true })
        assert.ok(await editor.isVisible() && await confirmation.isVisible())
        retryBody.resolve()
        await confirmation.waitFor({ state: 'hidden' })
        await editor.waitFor({ state: 'hidden' })
        assert.equal(await dialog.count(), 0)
        await page.locator('.notification[data-tone=info]').getByText('This expense has already been deleted.').waitFor()
      } else {
        await dialog.waitFor({ state: 'hidden' })
      }
      assert.deepEqual(revisions(), [1, 1])
      assert.deepEqual(await row(), removing ? deleted : changed)
    }
    assert.deepEqual(errors, [])
    console.log('PASS', scenario)
  } finally {
    release.resolve()
    sync.resolve()
    retryBody.resolve()
    await context.close()
  }
}

async function run(scenarios) {
  const runtime = await startRuntime()
  try {
    for (const scenario of scenarios) {
      try { await check(runtime, scenario) }
      catch (error) { console.error('FAIL', scenario, error); process.exitCode = 1 }
    }
  } finally { await runtime.close() }
}

try {
  await run(['false-offline', 'false-offline-retry', 'false-offline-confirmed'])
  await run(['remount', 'server', 'protocol', 'invalid', 'retry-read'])
  await run(['deleted', 'edit-deleted', 'review', 'confirmed', 'confirmed-delete'])
  await run(['timeout', 'card', 'nested', 'matching'])
} finally { await browser.close() }
