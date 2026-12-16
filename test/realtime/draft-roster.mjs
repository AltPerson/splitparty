// Build before running. Pass the baseline client directory to reproduce the old behavior.
import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import process from 'node:process'
import console from 'node:console'
import { resolve } from 'node:path'
import { URL } from 'node:url'
import { startRuntime, require } from './runtime.mjs'
import { verifyPickerCommitOrder } from './expense-picker-component.mjs'

const { chromium } = require(process.env.SPLITPARTY_PLAYWRIGHT_PACKAGE ?? 'playwright')
const baseline = process.argv[2]
const browser = await chromium.launch(process.env.SPLITPARTY_BROWSER_CHANNEL
  ? {channel:process.env.SPLITPARTY_BROWSER_CHANNEL} : {})
const runtime = await startRuntime(baseline ? resolve(baseline) : undefined)

async function call(actor, path, method = 'GET', data) {
  const response = await actor.request.fetch(runtime.origin + path, {method, headers:{
    Origin:runtime.origin, 'X-SplitParty-Finance':'expense-allocation-v4',
  }, ...(data === undefined ? {} : {data})})
  assert.ok(response.ok(), method + ' ' + path + ': ' + response.status() + ' ' + await response.text())
  return response.json()
}

async function waitFor(check, label) {
  const limit = Date.now() + 8000
  do { if (await check()) return; await pause(30) } while (Date.now() < limit)
  throw new Error('Timed out: '+label)
}

try {
  if (!baseline) await verifyPickerCommitOrder(browser, runtime.origin)
  const owner = await browser.newContext({locale:'uk-UA'})
  const member = await browser.newContext({locale:'uk-UA',viewport:{width:390,height:844},hasTouch:true,isMobile:true,reducedMotion:'reduce'})
  await Promise.all([owner,member].map(actor => call(actor,'/api/session','POST')))
  const created = await call(owner,'/api/rooms','POST',{name:'Draft roster fixture',displayName:'Owner'})
  const path = '/api/rooms/' + created.room.id
  const token = new URL(created.invitationUrl).hash.slice(1)
  const joined = await call(member,'/api/invitations/join','POST',{token,displayName:'Member'})
  const removed = await call(owner,path+'/participants','POST',{displayName:'Remove me'})
  const other = await call(owner,path+'/participants','POST',{displayName:'Keep me'})
  const page = await member.newPage()
  let ready = false
  page.on('websocket',socket => socket.on('framereceived',({payload}) => {
    if (typeof payload === 'string' && payload.startsWith('{') && JSON.parse(payload).type === 'ready') ready = true
  }))
  await page.goto(runtime.origin+path.replace('/api',''))
  await waitFor(() => ready && runtime.requests.filter(row => row.method === 'GET' && row.path.startsWith(path+'/expenses?include=active')).length >= 2,'initial synchronization')
  const remove = async id => {
    const {room} = await call(owner,path)
    return call(owner,path+'/remove-profile','POST',{participantId:id,actorVersion:room.membershipVersion,rosterVersion:room.rosterVersion})
  }
  const editor = page.getByRole('dialog',{name:'Додати витрату'})
  const title = editor.getByLabel('Назва витрати')
  const amount = editor.getByLabel('Сума',{exact:true})
  const save = editor.getByRole('button',{name:'Зберегти витрату'})
  const review = editor.getByRole('button',{name:'Переглянув розподіл'})
  const open = async (description, value) => {
    await page.getByRole('button',{name:'Додати витрату',exact:true}).click()
    await title.fill(description)
    await amount.fill(value)
  }
  const picker = page.getByRole('dialog',{name:'Хто ділить витрату?'})
  const chooseConsumers = editor.getByRole('button',{name:'Додати до витрати'})
  const expensePosts = () => runtime.requests.filter(row => row.path === path+'/expenses' && row.method === 'POST').length
  await open('Consumer recovery','48')
  await editor.getByText('Обрано: 4 з 4',{exact:true}).waitFor()
  await chooseConsumers.click()
  await picker.getByRole('checkbox',{name:'Remove me',exact:true}).waitFor()
  const start = runtime.requests.length
  const before = await runtime.control(created.room.id,'stats')
  await pause(500)
  assert.equal(runtime.requests.length,start,'idle must not start a room request')
  await remove(removed.id)
  await picker.getByRole('checkbox',{name:'Remove me',exact:true}).waitFor({state:'hidden'})
  if (!baseline) await picker.getByRole('status').filter({hasText:'Перевір оновлений розподіл.'}).waitFor()
  await picker.getByRole('button',{name:'Готово'}).click()
  await editor.getByText(baseline ? 'Обрано: 4 з 3' : 'Обрано: 3 з 3',{exact:true}).waitFor()
  assert.equal(await save.isDisabled(),true)
  assert.equal(await title.inputValue(),'Consumer recovery')
  assert.equal(await amount.inputValue(),'48')
  await pause(450)
  const after = await runtime.control(created.room.id,'stats')
  assert.equal(after.generation,before.generation)
  const requests = runtime.requests.slice(start)
  const counts = {
    gets:requests.filter(row => row.method === 'GET' && row.status !== 101).length,
    posts:requests.filter(row => row.method === 'POST').length,
    sockets:requests.filter(row => row.status === 101).length,
    d1Reads:requests.reduce((sum,row) => sum+(row.meter?.reads ?? 0),0),
    d1Writes:requests.reduce((sum,row) => sum+(row.meter?.writes ?? 0),0),
    doReads:after.reads-before.reads,
    doWrites:after.writes-before.writes,
    doFetches:after.invocations.fetch-before.invocations.fetch,
    doStorage:Object.entries(after.storageCalls).reduce((sum,[key,value]) => sum+value-(before.storageCalls[key] ?? 0),0),
  }
  assert.equal(expensePosts(),0)
  console.log(JSON.stringify({baseline:Boolean(baseline),counts}))

  await chooseConsumers.click()
  await picker.getByRole('button',{name:'Зняти всіх',exact:true}).click()
  await picker.getByRole('button',{name:'Готово'}).click()
  await editor.getByText(baseline ? 'Обрано: 1 з 3' : 'Обрано: 0 з 3',{exact:true}).waitFor()
  assert.equal(await save.isDisabled(),true)

  if (!baseline) {
    const added = await browser.newContext({locale:'uk-UA'})
    await call(added,'/api/session','POST')
    await call(added,'/api/invitations/join','POST',{token,displayName:'New arrival'})
    await editor.getByText('Обрано: 0 з 4',{exact:true}).waitFor()
    await chooseConsumers.click()
    assert.equal(await picker.getByRole('checkbox',{name:'New arrival'}).isChecked(),false)
    for (const name of ['Owner','Я','Keep me']) await picker.getByRole('checkbox',{name,exact:true}).check()
    await picker.getByRole('button',{name:'Готово'}).click()
    await editor.locator('.split-preview').getByText('16 ₴',{exact:true}).waitFor()
    assert.equal(await save.isDisabled(),true)
    await review.click()
    assert.equal(expensePosts(),0)
    await save.click()
    await editor.waitFor({state:'hidden'})
    assert.equal(expensePosts(),1)
    const {expenses} = await call(owner,path+'/expenses?include=active')
    assert.deepEqual(new Set(expenses[0].consumerIds),new Set([created.room.participantId,joined.participantId,other.id]))
    assert.equal(expenses[0].amount,4800)

    const payer = await call(owner,path+'/participants','POST',{displayName:'Free payer'})
    await page.getByText('5/15',{exact:true}).waitFor()
    await open('Payer recovery','25')
    const changePayer = editor.getByRole('button',{name:'Змінити платника'})
    const payers = page.getByRole('dialog',{name:'Хто оплатив?'})
    await changePayer.click()
    await payers.getByRole('radio',{name:'Free payer'}).check()
    await payers.getByRole('button',{name:'Готово'}).click()
    await remove(payer.id)
    await editor.getByRole('status').filter({hasText:'Обери, хто оплатив.'}).waitFor()
    assert.equal(await save.isDisabled(),true)
    assert.equal(await review.isDisabled(),true)
    assert.equal(await amount.inputValue(),'25')
    assert.equal(expensePosts(),1)
    await changePayer.click()
    assert.equal(await payers.getByRole('radio',{checked:true}).count(),0)
    await payers.getByRole('radio',{name:'Owner'}).check()
    await payers.getByRole('button',{name:'Готово'}).click()
    await review.click()
    assert.equal(expensePosts(),1)
    await save.click()
    await editor.waitFor({state:'hidden'})
    assert.equal(expensePosts(),2)
    const updated = await call(owner,path+'/expenses?include=active')
    assert.equal(updated.expenses.find(expense=>expense.description==='Payer recovery').payerId,created.room.participantId)
    const first = await call(owner,path+'/participants','POST',{displayName:'First deleted'})
    const second = await call(owner,path+'/participants','POST',{displayName:'Second deleted'})
    await page.getByText('6/15',{exact:true}).waitFor()
    await open('Editing during refresh','42')
    const release = Promise.withResolvers()
    let attempts = 0
    const overview = url => url.pathname === path+'/expenses' && url.searchParams.get('include') === 'active'
    const duringRefresh = async route => {
      attempts++
      if (attempts === 1) return route.abort()
      await release.promise
      return route.continue()
    }
    await page.route(overview,duringRefresh)
    try {
      await remove(first.id)
      await waitFor(() => attempts >= 2,'room read retries after network failure')
      assert.equal(await review.count(),0,'failed reads do not prune draft participants')
      await editor.getByText('Обрано: 6 з 6',{exact:true}).waitFor()
      await title.fill('Edited during refresh')
      await amount.fill('44')
    } finally { release.resolve() }
    const notice = editor.getByRole('status').filter({hasText:/^З розподілу прибрано:/})
    await notice.filter({hasText:'First deleted'}).waitFor()
    await page.unroute(overview,duringRefresh)
    await remove(second.id)
    await notice.filter({hasText:'First deleted'}).filter({hasText:'Second deleted'}).waitFor()
    await editor.getByText('Обрано: 4 з 4',{exact:true}).waitFor()
    assert.equal(await title.inputValue(),'Edited during refresh')
    assert.equal(await amount.inputValue(),'44')
    const leaving = (await call(added,path)).room
    await call(added,path+'/membership','POST',{action:'leave',actorVersion:leaving.membershipVersion,rosterVersion:leaving.rosterVersion})
    await notice.filter({hasText:'New arrival'}).waitFor({timeout:5000})
    await chooseConsumers.click()
    await picker.getByRole('status').filter({hasText:'Перевір оновлений розподіл.'}).waitFor()
    assert.equal(await picker.getByRole('checkbox',{name:/New arrival/}).count(),0)
    await picker.getByRole('button',{name:'Готово'}).click()
    await page.keyboard.press('Escape')
    await editor.waitFor({state:'hidden'})
    assert.equal(expensePosts(),2)

    const editFree = await call(owner,path+'/participants','POST',{displayName:'Edit-only profile'})
    await page.getByText('5/15',{exact:true}).waitFor()
    await page.getByRole('button',{name:'Редагувати витрату: Consumer recovery'}).click()
    const edit = page.getByRole('dialog',{name:'Редагувати витрату'})
    const editName = edit.getByLabel('Назва витрати')
    const editAmount = edit.getByLabel('Сума',{exact:true})
    await editName.fill('Edited safely')
    await editAmount.fill('60')
    await edit.getByRole('button',{name:'Додати до витрати'}).click()
    await picker.getByRole('checkbox',{name:'Edit-only profile'}).check()
    await picker.getByRole('button',{name:'Готово'}).click()
    await remove(editFree.id)
    const saveEdit = edit.getByRole('button',{name:'Зберегти зміни'})
    await edit.getByRole('status').filter({hasText:/^З розподілу прибрано:/}).filter({hasText:'Edit-only profile'}).waitFor()
    assert.equal(await editName.inputValue(),'Edited safely')
    assert.equal(await editAmount.inputValue(),'60')
    assert.equal(await saveEdit.isDisabled(),true)
    const patches = () => runtime.requests.filter(row => row.method === 'PATCH' && row.path.startsWith(path+'/expenses/')).length
    await edit.getByRole('button',{name:'Переглянув розподіл'}).click()
    assert.equal(patches(),0)
    await saveEdit.click()
    await edit.waitFor({state:'hidden'})
    assert.equal(patches(),1)
    console.log('PASS consumer review, clear/reopen picker, join and departure, removed payer, failed read and consecutive deletions, create and edit')

    for (const mode of ['consumers', 'payer']) {
      const asPayer = mode === 'payer'
      const description = asPayer ? 'Add payer in picker' : 'Add consumer in picker'
      const personName = asPayer ? 'Created payer' : 'Created consumer'
      const {participants} = await call(owner,path)
      const selectedBefore = participants.filter(person => person.membershipState === 'active').map(person => person.id)
      const writesBefore = expensePosts()
      const profilesBefore = runtime.requests.filter(row => row.path === path+'/participants' && row.method === 'POST').length
      await open(description,'48')
      await (asPayer ? changePayer : chooseConsumers).click()
      const activePicker = asPayer ? payers : picker
      await activePicker.getByRole('button',{name:'Додати нову людину'}).click()
      const add = page.getByRole('dialog',{name:'Як звати цю людину?'})
      await add.getByRole('textbox').fill(personName)
      await add.getByRole('button',{name:'Додати',exact:true}).click()
      await add.waitFor({state:'hidden'})
      const option = activePicker.getByRole(asPayer ? 'radio' : 'checkbox',{name:personName,exact:true})
      await option.waitFor()
      assert.equal(await option.isChecked(),true)
      await activePicker.getByRole('button',{name:'Готово'}).click()
      assert.equal(await review.count(),0)
      assert.equal(await editor.getByText(/Список людей неповний|Обери, хто оплатив/).count(),0)
      assert.equal(await title.inputValue(),description)
      assert.equal(await amount.inputValue(),'48')
      await editor.locator('.split-preview').getByText('12 ₴',{exact:true}).waitFor()
      assert.equal(expensePosts(),writesBefore)
      await save.click()
      await editor.waitFor({state:'hidden'})
      assert.equal(expensePosts(),writesBefore+1)
      assert.equal(runtime.requests.filter(row => row.path === path+'/participants' && row.method === 'POST').length,profilesBefore+1)
      const {participants: afterAdd} = await call(owner,path)
      const person = afterAdd.find(profile => profile.displayName === personName)
      const {expenses: savedExpenses} = await call(owner,path+'/expenses?include=active')
      const saved = savedExpenses.find(expense => expense.description === description)
      assert.equal(saved.amount,4800)
      assert.equal(saved.payerId,asPayer ? person.id : joined.participantId)
      assert.deepEqual(new Set(saved.consumerIds),new Set(asPayer ? selectedBefore : [...selectedBefore, person.id]))
    }
    console.log('PASS adding inside the consumer and payer pickers preserves selection, amount and reviewed split')

  }
} finally {
  await browser.close()
  await runtime.close()
}
