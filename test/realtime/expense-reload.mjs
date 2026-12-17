// Build with VITE_LANGUAGE_PREVIEW=1. Set SPLITPARTY_V4_SOURCE to an absolute
// path to built master 5a51104 for the additional paired rollback scenario.
import assert from 'node:assert/strict'
import console from 'node:console'
import process from 'node:process'
import { startRuntime, require } from './runtime.mjs'

const { chromium } = require(process.env.SPLITPARTY_PLAYWRIGHT_PACKAGE ?? 'playwright')
const browser = await chromium.launch({ channel: process.env.SPLITPARTY_BROWSER_CHANNEL })
const oldSource = process.env.SPLITPARTY_V4_SOURCE

async function check(mode) {
  const rollback = mode === 'rollback' || mode === 'double-loss'
  const noStorage = mode === 'roster-no-storage'
  const runtime = await startRuntime()
  const { origin } = runtime
  const context = await browser.newContext({locale:'en-US',reducedMotion:'reduce'})
  try {
    const post = async (path,data) => {
      const response = await context.request.post(origin+path,{headers:{Origin:origin},data})
      assert.equal(response.status(),201)
      return response.json()
    }
    await post('/api/session')
    const {room, invitationUrl} = await post('/api/rooms',{name:'Recovery',displayName:'Owner'})
    const root = '/api/rooms/'+room.id
    const location = origin+'/rooms/'+room.id
    const peer = mode === 'departure' ? await browser.newContext() : undefined
    if (peer) {
      const headers = { Origin: origin }
      assert.equal((await peer.request.post(origin+'/api/session',{headers})).status(),201)
      const joined = await peer.request.post(origin+'/api/invitations/join',{headers,
        data:{token:invitationUrl.split('#')[1],displayName:'Peer'}})
      assert.equal(joined.status(),201)
    } else await post(root+'/participants',{displayName:'Peer'})
    const page = await context.newPage()
    page.setDefaultTimeout(15000)
    const errors = []
    page.on('pageerror',e=>errors.push(e.message))
    const button = name => page.getByRole('button',{name,exact:true})
    const dialog = page.getByRole('dialog')
    const save = async name => {
      await dialog.getByLabel('Expense name',{exact:true}).fill(name)
      await dialog.getByLabel('Amount',{exact:true}).fill('12')
      await button('Save expense').click()
    }
    let fault
    const writes = []
    const refresh = mode === 'held-refresh' ? Promise.withResolvers() : undefined
    await page.route(origin+root+'/expenses**', async route => {
      const request = route.request()
      if (request.method() === 'GET') {
        if (refresh && writes.length === 2) await refresh.promise
        if (fault === 'network') return route.abort()
        if (typeof fault === 'number') return route.fulfill({status:fault,contentType:'text/html',body:'Unavailable'})
        return route.continue()
      }
      if (request.method() !== 'POST') return route.continue()
      const response = await route.fetch()
      const headers = request.headers()
      const { expense } = await response.json()
      writes.push({key:headers['idempotency-key'],protocol:headers['x-splitparty-finance'],
        guest:headers['x-expected-guest-id'],membership:headers['x-membership-version'],roster:headers['x-roster-version'],
        input:request.postData(),status:response.status(),id:expense?.id})
      if (writes.length === 1 || (mode === 'double-loss' && writes.length === 3)) return route.abort()
      // A receipt without an embedded overview requires a separate room read.
      if (refresh) return route.fulfill({ response, json: { expense } })
      return route.fulfill({response})
    })
    if (noStorage) {
      await page.goto(origin)
      await page.getByRole('link',{name:'Enter room: Recovery'}).click()
      await page.evaluate(() => {
        const storage = globalThis.Storage.prototype
        const write = storage.setItem
        storage.setItem = function(key,value) {
          if (key.startsWith('splitparty:expense-create-')) throw new Error('quota')
          write.call(this,key,value)
        }
      })
    } else await page.goto(location)
    await button('Add an expense').click()
    await save('Original')
    await button('Retry save').waitFor()
    assert.equal(writes[0].status,201)
    assert.ok(writes[0].key && writes[0].guest && writes[0].membership && writes[0].roster)
    const retained = () => page.evaluate(key=>Object.values(globalThis.sessionStorage).some(s=>s.includes(key)),writes[0].key)
    assert.equal(await retained(),!noStorage)
    const recover = button('Check expense save')
    if (mode === 'roster' || noStorage || peer) {
      if (peer) {
        const {room: current} = await (await peer.request.get(origin+root)).json()
        const leave = await peer.request.post(origin+root+'/membership',{headers:{Origin:origin},
          data:{action:'leave',actorVersion:current.membershipVersion,rosterVersion:current.rosterVersion}})
        assert.equal(leave.status(),200)
        await peer.close()
        await page.reload()
        await recover.click()
      } else await post(root+'/participants',{displayName:'Late'})
      await button('Retry save').click()
      const warning = page.getByText(/Save details are unavailable/)
      await warning.waitFor()
      assert.deepEqual(writes[1],{...writes[0],status:409,id:undefined})
      if (peer) {
        const {results} = await runtime.db.prepare('SELECT id, consumer_ids FROM expenses WHERE room_id=?').bind(room.id).all()
        assert.equal(results.length,1)
        assert.equal(results[0].id,writes[0].id)
        assert.deepEqual(JSON.parse(results[0].consumer_ids).sort(),JSON.parse(writes[0].input).consumerIds.sort())
      }
      if (noStorage) {
        // The warning can precede the end of the roster refresh. Escape must work once unlocked.
        await dialog.locator('button[aria-label="Close dialog"]:enabled').waitFor()
        await page.keyboard.press('Escape')
        await dialog.waitFor({state:'hidden'})
        await page.goBack()
        await page.getByRole('link',{name:'Enter room: Recovery'}).click()
        await button('Add an expense').waitFor()
        assert.ok(await recover.isVisible(),'remount lost the in-memory review warning')
      } else await page.reload()
      await recover.click()
      await warning.waitFor()
      assert.equal(await button('Retry save').count(),0)
      assert.equal(await retained(),false)
      assert.equal(writes.length,2)
      assert.deepEqual(errors,[])
      await button('Start a new purchase').click()
      await button('Save expense').waitFor()
      assert.equal(writes.length,2)
      console.log('PASS roster conflict keeps the review warning',mode)
      return
    }
    if (mode === 'removed') {
      await page.goto(origin)
      const deletion = await context.request.post(origin+root+'/delete',{headers:{Origin:origin}})
      assert.ok(deletion.ok())
      await page.goto(location)
      await page.waitForURL(origin+'/')
      await page.waitForFunction(()=>!Object.keys(globalThis.sessionStorage).some(key=>key.startsWith('splitparty:expense-create-')))
      assert.equal(writes.length,1)
      assert.equal(await recover.count(),0)
      assert.deepEqual(errors,[])
      console.log('PASS confirmed access loss clears the purchase')
      return
    }
    if (rollback) {
      await runtime.switchVersion(oldSource)
      // An already loaded v5 tab must not redirect a retry into a v4 UI.
      await button('Retry save').click()
      await page.getByText(/Versions differ/).waitFor()
      assert.deepEqual(writes[1],{...writes[0],status:409,id:undefined})
      assert.equal(await button('Reload page').count(),0)
      assert.ok(await retained())
      await page.goto(origin)
      await page.goto(location)
      await button('Add an expense').click()
      const warning = button('Refresh to review')
      const warned = await warning.isVisible()
      if (warned) {
        await warning.click()
        await button('I’ve reviewed the list').click()
      }
      await save('Separate')
      if (mode === 'double-loss') await dialog.getByText(/Could not confirm creation/).waitFor()
      else await dialog.waitFor({state:'hidden'})
      assert.equal(writes[2].protocol,'expense-allocation-v4')
      assert.equal(writes[2].status,201)
      assert.ok(await retained(),'v4 save erased the pending v5 purchase')
      assert.ok(warned,'v4 must warn before a separate purchase')
      await page.goto(origin)
      await runtime.switchVersion()
      await page.goto(location)
    } else if (refresh) {
      await page.reload()
    } else if (mode === 'network') {
      fault = mode
      await Promise.all([page.waitForResponse(r=>r.url().split('?')[0]===origin+root && r.status()===200),
        page.reload()])
      await recover.waitFor()
      assert.equal(await button('Add an expense').count(),0)
    } else {
      fault = mode
      await page.reload()
      await page.waitForURL(origin+'/')
      assert.equal(await recover.count(),0)
      assert.equal(await page.getByText('Original',{exact:true}).count(),0)
      assert.ok(await retained(),'generic denial erased the pending purchase')
      fault = undefined
      await page.goto(location)
    }
    await recover.click()
    if (mode === 'network') assert.ok(await button('Start a new purchase').isDisabled())
    assert.equal(writes.length,rollback?3:1)
    if (refresh) {
      try {
        await Promise.all([
          page.waitForRequest(r => writes.length === 2 && r.method() === 'GET' && r.url().startsWith(origin+root+'/expenses?')),
          button('Retry save').press('Enter'),
        ])
        const saving = button('Save expense')
        await saving.waitFor()
        assert.ok(await saving.isDisabled())
        assert.equal(await saving.getAttribute('aria-busy'), 'true')
        assert.equal(await retained(), false)
      } finally { refresh.resolve() }
    } else await button('Retry save').press('Enter')
    await dialog.waitFor({state:'hidden'})
    assert.equal(writes.length,rollback?4:2)
    assert.deepEqual(writes.at(-1),{...writes[0],status:200})
    assert.equal(await retained(),false)
    const db = await runtime.mf.getD1Database('DB','realtime')
    assert.equal((await db.prepare('SELECT expense_additions FROM rooms WHERE id=?').bind(room.id).first()).expense_additions,
      rollback?2:1)
    if (mode === 'double-loss') {
      const totals = await db.prepare('SELECT count(*) AS purchases, sum(amount) AS total FROM expenses WHERE room_id=?').bind(room.id).first()
      assert.deepEqual(totals,{purchases:2,total:2400})
      assert.ok(await recover.isVisible(),'confirming A erased the v4 warning for B')
      await page.reload()
      await recover.click()
      await page.getByText(/Save details are unavailable/).waitFor()
      assert.equal(await button('Retry save').count(),0)
      await button('Start a new purchase').click()
      await button('Save expense').waitFor()
      await page.reload()
      await button('Add an expense').waitFor()
      assert.equal(writes.length,4)
    }
    assert.equal(await recover.count(),0)
    assert.deepEqual(errors,[])
    console.log('PASS reload',mode)
  } finally {
    await context.close()
    await runtime.close()
  }
}

try {
  const cases = [401,403,404,'network','held-refresh','removed','departure','roster','roster-no-storage']
  if (oldSource) cases.push('rollback','double-loss')
  else console.log('NOT TESTED paired rollback without SPLITPARTY_V4_SOURCE')
  for (const mode of cases) {
    try { await check(mode) }
    catch (error) { console.error('FAIL reload',mode,error); process.exitCode=1 }
  }
} finally { await browser.close() }
