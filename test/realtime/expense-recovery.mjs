// Build with VITE_LANGUAGE_PREVIEW=1. Uses the same disposable Worker/D1/DO as browser.mjs.
import assert from 'node:assert/strict'
import console from 'node:console'
import process from 'node:process'
import { setTimeout as pause } from 'node:timers/promises'
import { startRuntime, require } from './runtime.mjs'

const { chromium } = require(process.env.SPLITPARTY_PLAYWRIGHT_PACKAGE ?? 'playwright')
const browser = await chromium.launch({ channel: process.env.SPLITPARTY_BROWSER_CHANNEL })
const runtime = await startRuntime()
const { origin, db } = runtime
const errors = []

async function testRecovery(scenario) {
  const memoryOnly = scenario === 'memory only'
  assert.ok(memoryOnly || scenario === 'reload at capacity', `Unknown recovery scenario: ${scenario}`)
  const locale = memoryOnly ? 'en-US' : 'uk-UA'
  const context = await browser.newContext({ locale, reducedMotion:'reduce',
    viewport: memoryOnly ? { width:1280, height:800 } : { width:390, height:844 } })
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => errors.push(error.message))
  const post = async (path,data) => {
    const result = await context.request.post(origin+path,{headers:{Origin:origin},data})
    assert.equal(result.status(),201)
    return result.json()
  }
  const {guestId} = await post('/api/session')
  const {room} = await post('/api/rooms',{name:'Recovery',displayName:'Owner'})
  const root = '/api/rooms/'+room.id
  const url = origin+root+'/expenses'
  const storageKey = 'splitparty:expense-create-v5:'+guestId+':'+room.id
  const legacyKey = 'splitparty:expense-create-review:'+guestId+':'+room.id
  const { id: peer } = await post(root+'/participants',{displayName:'Peer'})
  if (!memoryOnly) {
    const insert = db.prepare(`INSERT INTO expenses
      (id,room_id,description,amount,payer_id,consumer_ids,creator_id,last_actor_id,created_at,updated_at,revision,allocation_policy)
      VALUES (?,?,'Existing',100,?,?,?,?,unixepoch(),unixepoch(),1,'payer_remainder_v1')`)
    await db.batch(Array.from({length:49},()=>insert.bind(globalThis.crypto.randomUUID(),room.id,
      room.participantId,JSON.stringify([peer]),room.participantId,room.participantId)))
  }
  const button = name => page.getByRole('button',{name,exact:true})
  const en = locale === 'en-US'
  const add = button(en?'Add an expense':'Додати витрату')
  const check = button(en?'Check expense save':'Перевірити збереження витрати')
  const retry = button(en?'Retry save':'Повторити збереження')
  const dialog = page.getByRole('dialog')
  const save = button(en ? 'Save expense' : 'Зберегти витрату')
  const cafe = page.getByRole('heading', { name: 'Cafe', exact: true })
  const fillPurchase = async () => {
    await add.click()
    await dialog.getByLabel(en?'Expense name':'Назва витрати',{exact:true}).fill('Cafe')
    await dialog.getByLabel(en?'Amount':'Сума',{exact:true}).fill('123')
  }
  await page.goto(origin+'/rooms/'+room.id)
  await add.waitFor()
  const attempts = []
  const receipts = []
  const stats = () => runtime.control(room.id, 'stats')
  async function waitForSync(check, message) {
    const deadline = Date.now() + 8000
    do {
      const current = await stats()
      if (check(current)) return current
      await pause(30)
    } while (Date.now() < deadline)
    assert.fail(message)
  }
  const subscribed = () => waitForSync(s => s.sockets === 1, 'room subscription missing')
  async function expectFetches(count) {
    // The Worker schedules notify with waitUntil. The receipt can arrive first.
    const current = await waitForSync(s => s.invocations.fetch >= count, 'room notification missing')
    assert.equal(current.invocations.fetch, count)
  }
  const before = (await subscribed()).invocations.fetch
  const counters = () => db.prepare('SELECT expense_additions, sync_revision FROM rooms WHERE id=?').bind(room.id).first()
  const initial = await counters()
  async function expectPurchases(...ids) {
    await cafe.nth(ids.length - 1).waitFor()
    assert.equal(await cafe.count(), ids.length)
    const { results } = await db.prepare("SELECT id FROM expenses WHERE room_id=? AND description='Cafe' ORDER BY id")
      .bind(room.id).all()
    assert.deepEqual(results.map(row => row.id), ids.sort())
    assert.deepEqual(await counters(), {
      expense_additions: initial.expense_additions + ids.length,
      sync_revision: initial.sync_revision + ids.length,
    })
  }

  let blockReads = true
  await page.route(url+'**', async route => {
    const request = route.request()
    if (request.method() === 'GET' && blockReads) return route.abort()
    if (request.method() !== 'POST') return route.continue()
    const h = request.headers()
    attempts.push({
      key: h['idempotency-key'], guest: h['x-expected-guest-id'], protocol: h['x-splitparty-finance'],
      membership: h['x-membership-version'], roster: h['x-roster-version'], input: request.postData(),
    })
    if (memoryOnly && attempts.length === 2) {
      return route.fulfill({status:409,json:{error:{code:'financial_client_update_required'}}})
    }
    const response = await route.fetch()
    receipts.push({ status: response.status(), id: (await response.json()).expense?.id })
    if (receipts.length === 1) return route.abort()
    return route.fulfill({response})
  })
  if (memoryOnly) await page.evaluate(() => {
    const storage = globalThis.Storage.prototype
    const write = storage.setItem
    storage.setItem = function(key,value) {
      if (key.startsWith('splitparty:expense-create-v5:')) throw new Error('quota')
      write.call(this,key,value)
    }
  })
  await fillPurchase()
  if (memoryOnly) {
    await save.evaluate(button => {
      button.form.requestSubmit(button)
      button.form.requestSubmit(button)
    })
  } else await save.press('Enter')
  await retry.waitFor()
  if (memoryOnly) await page.getByText(/only available in memory/).waitFor()
  assert.equal(attempts.length,1)
  const [purchase] = attempts
  assert.ok(purchase.key)
  assert.equal(purchase.guest, guestId)
  assert.equal(purchase.protocol, 'expense-create-v5')
  const [created] = receipts
  assert.equal(created.status, 201)
  assert.ok(created.id)
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  if (!memoryOnly) {
    blockReads = false
    await page.reload()
    await check.waitFor()
    assert.equal(await add.isDisabled(),true)
    await subscribed()
  }
  await check.press('Enter')
  await retry.waitFor()
  assert.equal(attempts.length,1)
  const calls = before + 1 + (memoryOnly ? 0 : 1) // reload opens one more connection
  await expectFetches(calls)
  if (memoryOnly) {
    await retry.press('Enter')
    await page.getByText(/Retry after the server is updated/).waitFor()
    assert.equal(await button('Reload page').count(),0)
  }
  await retry.press('Enter')
  await dialog.waitFor({state:'hidden'})
  assert.equal(attempts.length, memoryOnly ? 3 : 2)
  for (const attempt of attempts.slice(1)) assert.deepEqual(attempt, purchase)
  assert.equal(receipts.length, 2)
  assert.deepEqual(receipts[1], { status: 200, id: created.id })
  await expectPurchases(created.id)
  assert.equal(await check.count(), 0)
  assert.equal((await stats()).invocations.fetch, calls)
  assert.equal(await page.evaluate(key=>globalThis.sessionStorage.getItem(key),storageKey),null)
  if (memoryOnly) {
    blockReads = false
    await fillPurchase()
    await save.press('Enter')
    await dialog.waitFor({state:'hidden'})
    assert.equal(attempts.length,4)
    const second = attempts.at(-1)
    assert.ok(second.key)
    assert.notEqual(second.key, purchase.key)
    assert.deepEqual(second, { ...purchase, key: second.key })
    const independent = receipts.at(-1)
    assert.equal(independent.status, 201)
    assert.ok(independent.id)
    assert.notEqual(independent.id, created.id)
    await expectPurchases(created.id, independent.id)
    await expectFetches(calls + 1)
    await page.reload() // remove the storage fault before seeding legacy entries
    await add.waitFor()
    for (const marker of ['1','{']) {
      await page.evaluate(([key,value])=>globalThis.sessionStorage.setItem(key,value),[marker==='1'?legacyKey:storageKey,marker])
      await page.reload()
      await check.click()
      await page.getByText(/Save details are unavailable/).waitFor()
      assert.equal(await retry.count(),0)
      await button('Start a new purchase').click()
      await save.waitFor()
      assert.equal(attempts.length,4)
    }
  }
  await context.close()
  console.log(memoryOnly ? 'PASS EN storage failure, two identical purchases, legacy and corrupt entries'
    : 'PASS UK reload at capacity, one save and notification')
}

async function testLeave() {
  const owner = await browser.newContext()
  const guest = await browser.newContext({ locale:'en-US', reducedMotion:'reduce' })
  const post = async (context,path,data) => {
    const response = await context.request.post(origin+path,{headers:{Origin:origin},data})
    assert.equal(response.status(),201)
    return response.json()
  }
  await post(owner,'/api/session')
  const {guestId} = await post(guest,'/api/session')
  const {room,invitationUrl} = await post(owner,'/api/rooms',{name:'Departure',displayName:'Owner'})
  await post(guest,'/api/invitations/join',{token:invitationUrl.split('#')[1],displayName:'Peer'})
  const page = await guest.newPage()
  page.setDefaultTimeout(8000)
  const root = origin+'/api/rooms/'+room.id
  const key = 'splitparty:expense-create-v5:'+guestId+':'+room.id
  await page.route(root+'/expenses',route=>route.request().method()==='POST' ? route.abort() : route.continue())
  await page.route(root+'/membership',route=>route.abort())
  await page.goto(origin+'/rooms/'+room.id)
  const button = name => page.getByRole('button',{name,exact:true})
  const dialog = page.getByRole('dialog')
  await button('Add an expense').click()
  await dialog.getByLabel('Expense name',{exact:true}).fill('Tea')
  await dialog.getByLabel('Amount',{exact:true}).fill('15')
  await button('Save expense').click()
  await button('Retry save').waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  const read = () => page.evaluate(key=>globalThis.sessionStorage.getItem(key),key)
  const pending = await read()
  assert.ok(pending)
  const leave = async () => {
    await button('Leave').click()
    await dialog.getByRole('button',{name:'Leave',exact:true}).click()
  }
  await leave()
  await dialog.getByText(/Could not confirm the change/).waitFor()
  assert.equal(await read(),pending)
  await page.unroute(root+'/membership')
  await page.reload()
  await button('Check expense save').waitFor()
  await leave()
  await page.waitForFunction(key=>globalThis.sessionStorage.getItem(key)===null,key)
  await guest.close()
  await owner.close()
  console.log('PASS only a confirmed departure clears the pending purchase')
}

try {
  await testRecovery('reload at capacity')
  await testRecovery('memory only')
  await testLeave()
  assert.deepEqual(errors,[])
} finally {
  await browser.close()
  await runtime.close()
}
