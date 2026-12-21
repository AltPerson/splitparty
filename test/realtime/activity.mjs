// Build first. Pass baseline client assets to run the same traffic without notices.
import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { resolve } from 'node:path'
import { URL } from 'node:url'
import process from 'node:process'
import console from 'node:console'
import { financeHeaders } from './runtime.mjs'
import { runBrowser } from './browser-runner.mjs'

const baselineAssets = process.argv[2]
const baseline = Boolean(baselineAssets) && process.argv[3] !== 'previous-profile'
const hasProfileEditNotices = !baselineAssets

async function until(predicate, label) {
  const deadline = Date.now() + 10_000
  do { if (await predicate()) return; await pause(30) } while (Date.now() < deadline)
  throw new Error('Timed out: ' + label)
}

await runBrowser(async (browser, runtime) => {
  async function call(actor, path, method = 'GET', data, headers = {}) {
    const response = await actor.context.request.fetch(runtime.origin + path, {
      method, headers: { Origin: runtime.origin, ...financeHeaders(method, path),
        ...(actor.guest ? { 'X-Expected-Guest-Id': actor.guest } : {}), ...headers },
      ...(data === undefined ? {} : { data }),
    })
    assert.ok(response.ok(), method + ' ' + path + ': ' + response.status() + ' ' + await response.text())
    return response.json()
  }

  async function actor(options = {}) {
    const result = { context: await browser.newContext({ locale: 'uk-UA', reducedMotion: 'reduce', ...options }) }
    result.guest = (await call(result, '/api/session', 'POST')).guestId
    return result
  }

  const intent = ({ details: { room } }) => ({
    'X-Membership-Version': String(room.membershipVersion), 'X-Roster-Version': String(room.rosterVersion),
  })
  async function checkGuideFeedback() {
    const host = await actor()
    const reader = await actor({
      viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, reducedMotion: 'no-preference',
    })
    const { room, invitationUrl } = await call(host, '/api/rooms', 'POST', { name: 'Guide', displayName: 'Host' })
    await call(reader, '/api/invitations/join', 'POST', { token: new URL(invitationUrl).hash.slice(1), displayName: 'Reader' })
    const mobile = reader.context
    const { page } = await open(reader, room)
    const path = '/api/rooms/' + room.id
    const overview = path + '/expenses?include=active'
    await until(() => runtime.requests.filter(r => r.path.startsWith(overview)).length >= 2, 'Guide ready snapshot')
    await page.getByRole('link', { name: 'Як користуватися' }).tap()
    const guide = page.getByRole('dialog', { name: 'Як користуватися' })
    const grip = guide.locator('.sheet-grip')
    const cdp = await mobile.newCDPSession(page)
    const moveAway = () => page.mouse.move(4, page.viewportSize().height - 4)
    await moveAway()
    const toast = guide.locator('.notification').filter({ hasText: 'Додано витрату.' })

    async function dragGrip() {
      const box = await grip.boundingBox()
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] })
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...point, y: point.y + 45 }] })
      await page.waitForFunction(() => {
        const sheet = globalThis.document.querySelector('dialog.sheet-dragging')
        return sheet && new globalThis.DOMMatrix(globalThis.getComputedStyle(sheet).transform).m42 > 0
      })
    }
    async function cancelDrag() {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
    }
    async function addExpense(description) {
      await call(host, path + '/expenses', 'POST', {
        description, amount: 100, payerId: room.participantId, consumerIds: [room.participantId],
      }, intent(await call(host, overview)))
    }
    async function checkVisibleToast() {
      await toast.waitFor({ state: 'attached' })
      await guide.evaluate(node => Promise.allSettled(node.getAnimations({ subtree: true }).map(a => a.finished)))
      assert.equal(await guide.evaluate(node => globalThis.getComputedStyle(node).transform), 'none')
      assert.equal(await toast.getAttribute('data-host-moving'), null)
      assert.ok(await toast.evaluate(node => {
        const rect = node.getBoundingClientRect()
        return node.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
          rect.top >= 0 && rect.bottom <= globalThis.innerHeight && rect.left >= 0 && rect.right <= globalThis.innerWidth
      }))
    }

    for (const gesture of ['tap', 'cancel']) {
      if (gesture === 'tap') await grip.tap()
      else {
        await dragGrip()
        await cancelDrag()
      }
      await guide.getByRole('button', { name: 'Далі' }).tap()
      await guide.getByText(gesture === 'tap' ? '2 / 6' : '3 / 6', { exact: true }).waitFor()
      await guide.evaluate(node => {
        const observer = new globalThis.MutationObserver(() => {
          if (!node.querySelector('.notification:not([data-host-moving])')) return
          globalThis.toastShown = globalThis.performance.now()
          observer.disconnect()
        })
        globalThis.toastShown = undefined
        observer.observe(node, { subtree: true, childList: true, attributeFilter: ['data-host-moving'] })
      })
      await addExpense(gesture)
      await checkVisibleToast()
      let paused = 0
      if (gesture === 'tap') {
        await toast.hover()
        assert.ok(await toast.evaluate(node => node.matches(':hover')))
        const start = Date.now()
        await pause(2100) // Longer than the full lifetime. Hover must keep the card alive.
        assert.equal(await toast.getAttribute('data-leaving'), null)
        await moveAway()
        paused = Date.now() - start
      }
      assert.ok(await toast.evaluate(node => !node.ownerDocument.hidden &&
        !node.matches(':hover, :focus-within, [data-host-moving], [data-leaving]')))
      await toast.waitFor({ state: 'detached', timeout: 4000 })
      const elapsed = await page.evaluate(() => globalThis.performance.now() - globalThis.toastShown) - paused
      assert.ok(elapsed >= 1960 && elapsed < 3000, 'Expected the normal 2s lifetime plus exit animation')
    }
    // Switching to reduced motion cancels the return transition without an end event.
    await addExpense('cancel return')
    await checkVisibleToast()
    await dragGrip()
    await guide.locator('.notification[data-host-moving]').waitFor({ state: 'attached' })
    await guide.evaluate(sheet => {
      for (const type of ['transitionrun', 'transitioncancel']) {
        sheet.addEventListener(type, event => {
          if (event.target === sheet && event.propertyName === 'transform') sheet.dataset[type] = 'true'
        })
      }
    })
    await cancelDrag()
    await page.locator('dialog[data-transitionrun]').waitFor()
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await page.locator('dialog[data-transitioncancel]').waitFor()
    await page.evaluate(() => new Promise(resolve => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve))))
    await checkVisibleToast()
    await toast.waitFor({ state: 'detached', timeout: 4000 })
    await mobile.close()
    await host.context.close()
  }

  const owner = await actor(), peer = await actor(), newcomer = await actor()
  const created = await call(owner, '/api/rooms', 'POST', { name: 'Live activity fixture', displayName: 'Owner' })
  const path = '/api/rooms/' + created.room.id
  const token = new URL(created.invitationUrl).hash.slice(1)
  await call(peer, '/api/invitations/join', 'POST', { token, displayName: 'Peer' })

  async function open(actor, room = created.room) {
    const page = await actor.context.newPage()
    const client = { page, ready: 0 }
    await page.addInitScript(() => {
      let previous = ''
      globalThis.roomNotices = []
      new globalThis.MutationObserver(() => {
        const notice = globalThis.document.querySelector('[data-notification-polite]')?.textContent ?? ''
        if (notice && notice !== previous) globalThis.roomNotices.push(notice.replace(/[\u2068\u2069]/gu,''))
        previous = notice
      }).observe(globalThis.document, { childList: true, subtree: true, characterData: true })
    })
    page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
      if (runtime.parseFrame(payload)?.type === 'ready') client.ready++
    }))
    await page.goto(runtime.origin + '/rooms/' + room.id)
    await page.getByRole('heading', { name: room.name, exact: true }).waitFor()
    await until(() => client.ready > 0, 'live browser subscription')
    return client
  }
  if (!baselineAssets) await checkGuideFeedback()
  const a = await open(owner), b = await open(peer), duplicate = await open(peer)
  const clients = [a,b,duplicate]
  const watched = [b,duplicate]
  const overview = path + '/expenses?include=active'
  const notices = client => client.page.locator('.notification-content p')
  const reads = () => runtime.requests.filter(request => request.method === 'GET' && request.path.startsWith(overview)).length
  await until(() => reads() >= clients.length * 2, 'initial and ready snapshots')
  for (const client of clients) assert.equal(await notices(client).count(), 0)
  const costs = {}
  async function measure(label, job) {
    const start = runtime.requests.length
    const before = await runtime.control(created.room.id,'stats')
    await job()
    const after = await runtime.control(created.room.id,'stats')
    assert.equal(after.generation,before.generation)
    const requests = runtime.requests.slice(start)
    const sum = key => requests.reduce((total, request) => total + (request.meter?.[key] ?? 0), 0)
    costs[label] = { gets:requests.filter(request => request.method === 'GET' && request.status !== 101).length,
      posts:requests.filter(request => request.method === 'POST').length,
      patches:requests.filter(request => request.method === 'PATCH').length,
      deletes:requests.filter(request => request.method === 'DELETE').length,
      sockets:requests.filter(request => request.status === 101).length,
      d1Reads:sum('reads'), d1Writes:sum('writes'), doFetches:after.invocations.fetch-before.invocations.fetch,
      doReads:after.reads-before.reads, doWrites:after.writes-before.writes,
      doAlarms:after.invocations.alarm-before.invocations.alarm,
      doStorage:Object.entries(after.storageCalls).reduce((total,[key,value]) => total + value-(before.storageCalls[key] ?? 0),0) }
  }

  async function expectNotice(message, targets = watched, enabled = !baseline) {
    for (const client of targets) {
      if (!enabled) assert.equal(await notices(client).count(), 0)
      else {
        try {
          await client.page.waitForFunction(expected => globalThis.roomNotices.includes(expected), message, {timeout: 8000})
        } catch (error) {
          throw new Error('Missing announcement: ' + message + '; observed: ' +
            (await client.page.evaluate(() => globalThis.roomNotices)).join(' | '), {cause:error})
        }
        assert.equal(await client.page.evaluate(expected => globalThis.roomNotices.filter(value => value === expected).length, message),1)
        await client.page.evaluate(() => globalThis.document.querySelector('.notification button')?.click())
      }
    }
  }

  const overviewState = () => call(owner, overview)
  const fields = { description: 'Remote lunch', amount: 12000, payerId: created.room.participantId, consumerIds: [created.room.participantId] }
  const add = async description => (await call(owner, path+'/expenses','POST',{ ...fields, description },intent(await overviewState()))).expense
  async function waitForExpense(description) {
    for (const client of clients) await client.page.locator('.expense-section').getByText(description,{exact:true}).waitFor()
  }

  await measure('idle', async () => { const count = reads(); await pause(700); assert.equal(reads(), count) })
  await b.page.getByRole('button', { name: 'Додати витрату' }).click()
  const draft = b.page.getByRole('dialog', { name: 'Додати витрату' })
  await draft.getByLabel('Назва витрати').fill('Still editing')
  await a.page.getByRole('button', { name: 'Додати витрату' }).click()
  const ownerDraft = a.page.getByRole('dialog', { name: 'Додати витрату' })
  await ownerDraft.getByLabel('Назва витрати').fill(fields.description)
  await ownerDraft.getByLabel('Сума', { exact: true }).fill('120')
  await measure('create', async () => {
    await ownerDraft.getByRole('button', { name: 'Зберегти витрату' }).click()
    await ownerDraft.waitFor({ state: 'hidden' })
    await waitForExpense(fields.description)
    await a.page.locator('[data-notification-polite]').filter({hasText:'Витрату збережено.'}).waitFor({state:'attached'})
    assert.equal(await notices(a).count(),1)
    await a.page.evaluate(() => globalThis.document.querySelector('.notification button')?.click())
    await expectNotice('Додано витрату.')
    assert.equal(await draft.getByLabel('Назва витрати').inputValue(), 'Still editing')
  })
  await b.page.keyboard.press('Escape')
  await draft.waitFor({ state: 'hidden' })
  let saved = (await overviewState()).expenses[0]
  await measure('edit', async () => {
    saved = (await call(owner, path+'/expenses/'+saved.id,'PATCH',
      { ...fields, description:'Edited lunch', expectedRevision:saved.revision },intent(await overviewState()))).expense
    await waitForExpense('Edited lunch')
    await expectNotice('Витрату змінено.')
    assert.equal(await notices(a).count(),0)
  })
  await measure('delete', async () => {
    await call(owner, path+'/expenses/'+saved.id,'DELETE',{expectedRevision:saved.revision},intent(await overviewState()))
    for (const client of clients) await client.page.locator('.expense-section').getByText('Edited lunch',{exact:true}).waitFor({state:'hidden'})
    await expectNotice('Витрату видалено з кімнати.')
  })
  await measure('burst', async () => {
    const revisions = intent(await overviewState())
    // Commit both writes before sending one existing repair signal.
    for (const description of ['Burst one','Burst two']) {
      await call(owner, path+'/expenses','POST',{ ...fields, description },{ ...revisions, 'X-Test-Drop-Notify':'1' })
    }
    await runtime.control(created.room.id,'repair')
    await waitForExpense('Burst two')
    await expectNotice('Кімнату оновлено.')
  })
  await measure('reconnect', async () => {
    const ready = b.ready
    await peer.context.setOffline(true)
    await b.page.getByText('Немає мережі.', {exact:false}).waitFor()
    await add('While offline')
    await peer.context.setOffline(false)
    await until(() => b.ready > ready, 'reconnected browser')
    await waitForExpense('While offline')
    await pause(350)
    for (const client of watched) assert.equal(await notices(client).count(),0)
  })
  await measure('free profile and join', async () => {
    await a.page.getByRole('button',{name:/^Люди,/}).click()
    await a.page.getByRole('button',{name:'Додати людину',exact:true}).click()
    const addPerson = a.page.getByRole('dialog',{name:'Люди'})
    await addPerson.getByRole('textbox').fill('Free name')
    await addPerson.getByRole('button',{name:'Додати',exact:true}).click()
    await addPerson.getByRole('status').filter({hasText:'Людину додано.'}).waitFor({state:'attached'})
    await a.page.keyboard.press('Escape')
    await addPerson.waitFor({state:'hidden'})
    for (const client of clients) await client.page.getByText('3/15',{exact:true}).waitFor()
    await expectNotice('Додано вільний профіль «Free name».')
    assert.equal(await notices(a).count(),0)
    await call(newcomer,'/api/invitations/join','POST',{token,displayName:'New guest'})
    for (const client of clients) await client.page.getByText('4/15',{exact:true}).waitFor()
    await expectNotice('«New guest» тепер у кімнаті.',clients)
  })
  await measure('rename and remove free profile', async () => {
    await call(owner, path+'/participants','POST',{displayName:'Profile A'})
    for (const client of clients) await client.page.getByText('5/15',{exact:true}).waitFor()
    await expectNotice('Додано вільний профіль «Profile A».',clients)
    const view = await overviewState()
    const free = view.details.participants.find(person => person.displayName === 'Profile A')
    const denied = await owner.context.request.post(runtime.origin + path + '/remove-profile', {
      headers: { Origin:runtime.origin, 'X-Expected-Guest-Id':owner.guest },
      data:{ participantId:free.id, actorVersion:view.details.room.membershipVersion, rosterVersion:view.details.room.rosterVersion+1 },
    })
    assert.equal(denied.status(),409)
    const readsAfterDenial = reads()
    await pause(400)
    assert.equal(reads(),readsAfterDenial)
    for (const client of clients) assert.equal(await notices(client).count(),0)

    await b.page.getByRole('button',{name:'Додати витрату'}).click()
    await draft.getByLabel('Назва витрати').fill('Draft through profile changes')
    await a.page.getByRole('button',{name:/^Люди,/}).click()
    const people = a.page.getByRole('dialog',{name:'Люди',exact:true})
    await people.getByRole('listitem').filter({hasText:'Profile A'}).waitFor()
    // Include the existing People-open and post-write reconciliation reads in both runs.
    await pause(450)
    await people.getByRole('listitem').filter({hasText:'Profile A'}).getByRole('button',{name:'Перейменувати вільний профіль'}).click()
    const rename = a.page.getByRole('dialog',{name:'Перейменувати вільний профіль'})
    await rename.getByRole('textbox').fill('Profile B')
    await rename.getByRole('button',{name:'Зберегти'}).click()
    await rename.waitFor({state:'hidden'})
    await expectNotice('Вільний профіль «Profile A» перейменовано на «Profile B».',watched,hasProfileEditNotices)
    assert.equal(await notices(a).count(),0)
    await pause(450)

    await people.getByRole('listitem').filter({hasText:'Profile B'}).getByRole('button',{name:'Видалити вільний профіль'}).click()
    const confirm = a.page.getByRole('dialog',{name:'Видалити вільний профіль?'})
    await confirm.getByRole('button',{name:'Видалити вільний профіль'}).click()
    await confirm.waitFor({state:'hidden'})
    await expectNotice('Вільний профіль «Profile B» видалено.',watched,hasProfileEditNotices)
    const own = await a.page.evaluate(() => globalThis.roomNotices)
    assert.ok(own.every(message => !message.includes('перейменовано на «Profile B»') && !message.includes('«Profile B» видалено')))
    await pause(450)
    assert.equal(await draft.getByLabel('Назва витрати').inputValue(),'Draft through profile changes')
    await a.page.keyboard.press('Escape')
    await b.page.keyboard.press('Escape')
    await draft.waitFor({state:'hidden'})
    for (const client of clients) await client.page.getByText('4/15',{exact:true}).waitFor()
  })
  await measure('claim, leave, restore, kick and final settlement', async () => {
    const view = await overviewState()
    const free = view.details.participants.find(person => person.displayName === 'Free name')
    const claimant = await actor()
    let before = reads()
    await call(claimant,'/api/invitations/join','POST',{token,participantId:free.id,rosterVersion:view.details.room.rosterVersion})
    await until(() => reads() >= before + 3, 'claimed profile snapshots')
    await expectNotice('До кімнати приєдналися як «Free name».',clients)

    const current = async () => (await overviewState()).details
    const newborn = (await current()).participants.find(person => person.displayName === 'New guest')
    const {room: memberRoom} = await call(newcomer,path)
    await call(newcomer,path+'/membership','POST',{action:'leave',
      actorVersion:memberRoom.membershipVersion,rosterVersion:memberRoom.rosterVersion})
    for (const client of clients) await client.page.getByRole('button',{name:/^Люди, 3 людини\./}).waitFor()
    await expectNotice('«New guest» більше не в кімнаті.',clients)

    const left = await current()
    await call(newcomer,'/api/invitations/restore','POST',{roomId:created.room.id,rosterVersion:left.room.rosterVersion,
      membershipVersion:left.participants.find(person => person.id === newborn.id).membershipVersion})
    for (const client of clients) await client.page.getByRole('button',{name:/^Люди, 4 людини\./}).waitFor()
    await expectNotice('«New guest» знову в кімнаті.',clients)

    const kicked = await open(newcomer)
    const kick = await current()
    before = reads()
    await call(owner,path+'/membership','POST',{action:'kick',actorVersion:kick.room.membershipVersion,rosterVersion:kick.room.rosterVersion,
      subjectId:newborn.id,subjectVersion:kick.participants.find(person => person.id === newborn.id).membershipVersion})
    await kicked.page.getByRole('heading',{name:'Live activity fixture'}).waitFor({state:'hidden'})
    assert.equal(await notices(kicked).filter({hasText:'New guest'}).count(),0)
    await until(() => reads() >= before + 3,'remaining guests reconcile the kick')
    await expectNotice('Профіль «New guest» вилучено з кімнати.')

    const final = await overviewState()
    await call(owner,path+'/settlements','POST',{confirmed:true,
      selection:final.expenses.map(expense => ({expenseId:expense.id,expectedRevision:expense.revision}))},intent(final))
    for (const client of clients) await client.page.getByRole('heading',{name:'Фінальний підрахунок збережено',exact:true}).waitFor()
    await expectNotice('Фінальний підрахунок збережено.')
  })
  console.log(JSON.stringify({baseline:Boolean(baseline),costs},null,2))
}, { assets: baselineAssets ? resolve(baselineAssets) : undefined })
