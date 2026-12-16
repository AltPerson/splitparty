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

async function test(en) {
  const context = await browser.newContext({ locale: en ? 'en-US' : 'uk-UA', reducedMotion:'reduce',
    viewport: en ? { width:1280, height:800 } : { width:390, height:844 } })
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
  if (!en) {
    const insert = db.prepare(`INSERT INTO expenses
      (id,room_id,description,amount,payer_id,consumer_ids,creator_id,last_actor_id,created_at,updated_at,revision,allocation_policy)
      VALUES (?,?,'Existing',100,?,?,?,?,unixepoch(),unixepoch(),1,'payer_remainder_v1')`)
    await db.batch(Array.from({length:49},()=>insert.bind(globalThis.crypto.randomUUID(),room.id,
      room.participantId,JSON.stringify([peer]),room.participantId,room.participantId)))
  }
  const button = name => page.getByRole('button',{name,exact:true})
  const add = button(en?'Add an expense':'Додати витрату')
  const check = button(en?'Check expense save':'Перевірити збереження витрати')
  const retry = button(en?'Retry save':'Повторити збереження')
  const dialog = page.getByRole('dialog')
  const save = async () => {
    await add.click()
    await dialog.getByLabel(en?'Expense name':'Назва витрати',{exact:true}).fill('Cafe')
    await dialog.getByLabel(en?'Amount':'Сума',{exact:true}).fill('123')
    await button(en?'Save expense':'Зберегти витрату').press('Enter')
  }
  await page.goto(origin+'/rooms/'+room.id)
  await add.waitFor()
  const attempts = []
  const stats = async () => (await runtime.control(room.id,'stats')).invocations.fetch
  const subscribed = async () => {
    const deadline = Date.now()+8000
    while ((await runtime.control(room.id,'stats')).sockets !== 1) {
      assert.ok(Date.now()<deadline,'room subscription missing')
      await pause(30)
    }
  }
  await subscribed()
  const before = await stats()
  const read = () => db.prepare('SELECT expense_additions, sync_revision FROM rooms WHERE id=?').bind(room.id).first()
  const initial = await read()
  let blockReads = true
  let incompatible = en
  await page.route(url+'**', async route => {
    const request = route.request()
    if (request.method() === 'GET' && blockReads) return route.abort()
    if (request.method() !== 'POST') return route.continue()
    const h = request.headers()
    attempts.push([h['idempotency-key'], h['x-membership-version'], h['x-roster-version'], request.postData()])
    if (attempts.length === 2 && incompatible) {
      incompatible = false
      return route.fulfill({status:409,json:{error:{code:'financial_client_update_required'}}})
    }
    const response = await route.fetch()
    if (attempts.length === 1) {
      assert.equal(response.status(),201)
      return route.abort()
    }
    assert.equal(response.status(),attempts.length===(en?3:2) ? 200 : 201)
    return route.fulfill({response})
  })
  if (en) await page.evaluate(() => {
    const storage = globalThis.Storage.prototype
    const write = storage.setItem
    storage.setItem = function(key,value) {
      if (key.startsWith('splitparty:expense-create-v5:')) throw new Error('quota')
      write.call(this,key,value)
    }
  })
  await save()
  await retry.waitFor()
  if (en) await page.getByText(/only available in memory/).waitFor()
  assert.equal(attempts.length,1)
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'hidden'})
  if (!en) {
    blockReads = false
    await page.reload()
    await check.waitFor()
    assert.equal(await add.isDisabled(),true)
    await subscribed()
  }
  await check.press('Enter')
  await retry.waitFor()
  assert.equal(attempts.length,1)
  const calls = await stats()
  if (en) {
    await retry.press('Enter')
    await page.getByText(/Retry after the server is updated/).waitFor()
    assert.equal(await button('Reload page').count(),0)
  }
  await retry.press('Enter')
  await dialog.waitFor({state:'hidden'})
  assert.equal(attempts.length,en?3:2)
  assert.ok(attempts[0][0])
  for (const attempt of attempts) assert.deepEqual(attempts[0],attempt)
  assert.deepEqual(await read(),{expense_additions:initial.expense_additions+1,sync_revision:initial.sync_revision+1})
  assert.equal(await stats(),calls)
  assert.equal(calls,before+1+(en?0:1)) // reload opens one more connection
  assert.equal(await page.evaluate(key=>globalThis.sessionStorage.getItem(key),storageKey),null)
  if (en) {
    blockReads = false
    await save()
    await dialog.waitFor({state:'hidden'})
    assert.equal(attempts.length,4)
    assert.notEqual(attempts[0][0],attempts[3][0])
    assert.equal(attempts[0][3],attempts[3][3])
    assert.equal((await read()).expense_additions,2)
    await page.reload() // remove the storage fault before seeding legacy entries
    await add.waitFor()
    for (const marker of ['1','{']) {
      await page.evaluate(([key,value])=>globalThis.sessionStorage.setItem(key,value),[marker==='1'?legacyKey:storageKey,marker])
      await page.reload()
      await check.click()
      await page.getByText(/Save details are unavailable/).waitFor()
      assert.equal(await retry.count(),0)
      await button('Start a new purchase').click()
      await button('Save expense').waitFor()
      assert.equal(attempts.length,4)
    }
  }
  await context.close()
  console.log(en?'PASS EN storage failure, two identical purchases, legacy and corrupt entries':'PASS UK reload at capacity, one save and notification')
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
  await test(false)
  await test(true)
  await testLeave()
  assert.deepEqual(errors,[])
} finally {
  await browser.close()
  await runtime.close()
}
