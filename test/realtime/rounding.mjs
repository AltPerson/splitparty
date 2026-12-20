// Build with VITE_LANGUAGE_PREVIEW=1 first. Uses disposable local Worker/D1/DO.
import assert from 'node:assert/strict'
import { URL } from 'node:url'
import process from 'node:process'
import console from 'node:console'
import { financeHeaders, require, startRuntime } from './runtime.mjs'

const { chromium } = require(process.env.SPLITPARTY_PLAYWRIGHT_PACKAGE ?? 'playwright')
const browser = await chromium.launch(process.env.SPLITPARTY_BROWSER_CHANNEL
  ? { channel: process.env.SPLITPARTY_BROWSER_CHANNEL } : {})
const runtime = await startRuntime()
const payerCostLabel = /Моя витрата|Витрата платника|My cost|Payer’s cost/

const guests = new Map()
async function call(context, path, method = 'GET', data, intent = {}) {
  const response = await context.request.fetch(runtime.origin + path, { method,
    headers: { Origin: runtime.origin, ...financeHeaders(method, path),
      ...(guests.has(context) && { 'X-Expected-Guest-Id': guests.get(context) }), ...intent },
    ...(data === undefined ? {} : { data }),
  })
  assert.ok(response.ok(), method + ' ' + path + ': ' + response.status() + ' ' + await response.text())
  const result = await response.json()
  if (path === '/api/session') guests.set(context, result.guestId)
  return result
}

async function noPayerCost(scope) {
  assert.equal(await scope.getByText(payerCostLabel).count(), 0)
}

async function note(scope, text) {
  const row = scope.locator('.expense-rounding-note')
  await row.getByText(text).waitFor()
  await row.locator('.rounding-coffee').waitFor()
  const edges = await row.evaluate(element => {
    const read = node => node.ownerDocument.defaultView.getComputedStyle(node)
    return {
      divider: read(element).borderBlockStartWidth,
      margin: read(element).marginBlockStart,
      padding: read(element).paddingBlockStart,
      outerBorder: read(element.parentElement).borderBlockStartWidth,
    }
  })
  assert.equal(edges.divider, '0px')
  assert.ok(Number.parseFloat(edges.margin) > 0 || Number.parseFloat(edges.padding) > 0)
  await noPayerCost(scope)
  return edges
}

try {
  const owner = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'uk-UA', reducedMotion: 'reduce' })
  const peer = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US', reducedMotion: 'reduce' })
  const third = await browser.newContext({ locale: 'uk-UA', viewport: { width: 390, height: 844 } })
  await Promise.all([owner,peer,third].map(context => call(context,'/api/session','POST')))
  const created = await call(owner,'/api/rooms','POST',{name:'Rounding fixture',displayName:'Owner'})
  const path = '/api/rooms/' + created.room.id
  const token = new URL(created.invitationUrl).hash.slice(1)
  const b = await call(peer,'/api/invitations/join','POST',{token,displayName:'Peer'})
  const c = await call(third,'/api/invitations/join','POST',{token,displayName:'Third'})
  const fields = { payerId:created.room.participantId, consumerIds:[created.room.participantId,b.participantId,c.participantId] }
  async function add(actor, description, amount) {
    const {room} = await call(actor,path)
    await call(actor,path+'/expenses','POST',{...fields,description,amount},{
      'X-Membership-Version':String(room.membershipVersion),'X-Roster-Version':String(room.rosterVersion),
    })
  }
  await add(owner,'Owner rounded',10000)
  await add(peer,'Peer rounded',10000)
  await add(owner,'Even split',9900)
  const a = await owner.newPage(), p = await peer.newPage()
  const url = runtime.origin + '/rooms/' + created.room.id
  await Promise.all([a,p].map(page => page.goto(url)))
  assert.equal(await p.locator('html').getAttribute('lang'),'en')
  const card = (scope, title) => scope.locator('.expense-card').filter({ hasText:title })
  const ownCopy = /округлення покриваю Я/
  const otherCopy = /Rounding: .*covered by Owner/
  const money = async locator => (await locator.textContent()).replace(/\s/gu,'')
  for (const [page,copy,recipient,senders] of [[a,ownCopy,'Я',['Peer','Third']],[p,otherCopy,'Owner',['Me','Third']]]) {
    for (const title of ['Owner rounded','Peer rounded','Even split']) {
      const item = card(page,title)
      const even = title === 'Even split'
      const author = title === 'Peer rounded' ? p : a
      await item.waitFor()
      assert.equal(await item.locator('.expense-edit').count(),page === author ? 2 : 0)
      assert.equal(await money(item.locator('.expense-card-heading .expense-amount')),even ? '99₴' : '100₴')
      assert.equal(await item.locator('.expense-split-overview .expense-split').innerText(),
        page === a ? '3 людини · включно зі мною' : '3 people · including the payer')
      assert.equal(await money(item.locator('.expense-split-portion')),even ? (page === a ? 'По33₴' : 'Each33₴') : '≈33,33₴')
      await item.locator('.expense-flow-direction').waitFor()
      const list = item.getByRole('list',{ name:page === a ? 'Хто переказує за витрату' : 'People sending money' })
      assert.deepEqual((await list.locator('li span').allTextContents()).sort(),senders)
      assert.equal(await money(item.locator('.expense-flow-people .money')),even ? '33₴' : '33,33₴')
      assert.equal(await item.locator('.expense-flow-recipient-name').innerText(),recipient)
      assert.equal(await money(item.locator('.expense-flow-recipient .money')),even ? '66₴' : '66,66₴')
      if (even) assert.equal(await item.locator('.expense-rounding-note').count(),0)
      else await note(item,copy)
    }
  }
  async function checkCardFit(item) {
    await item.waitFor()
    const problems = await item.evaluate(el => {
      const card = el.getBoundingClientRect()
      const nodes = el.querySelectorAll('.expense-edit, .show-shares, .expense-flow-direction, .expense-flow-recipient-name, .expense-flow-label, .expense-flow-senders li, .expense-amount, .expense-split-overview, .expense-payer')
      return [...nodes].filter(node => {
        const rect = node.getBoundingClientRect()
        return rect.left < card.left || rect.right > card.right || rect.width === 0 ||
          node.scrollWidth > node.clientWidth + 1 || (node.tagName === 'BUTTON' && (rect.width < 44 || rect.height < 44))
      }).map(node => node.className)
    })
    assert.deepEqual(problems,[])
  }
  for (const [width,height] of [[320,568],[360,640],[390,844],[430,932],[844,390],[1280,800],[1920,1080]]) {
    await a.setViewportSize({width,height})
    const item = card(a,'Peer rounded')
    await item.waitFor()
    await a.evaluate(() => globalThis.document.fonts.ready)
    await item.evaluate(el => el.scrollIntoView({block:'start',behavior:'instant'}))
    await checkCardFit(item)
    await checkCardFit(card(a,'Owner rounded'))
    if (process.env.SHOTS) await a.screenshot({path: process.env.SHOTS + '/' + width + '.png'})
    const recipient = item.locator('.expense-flow-recipient-name')
    await recipient.scrollIntoViewIfNeeded()
    assert.ok(await recipient.evaluate(el => {
      const box = el.getBoundingClientRect()
      return el.contains(el.ownerDocument.elementFromPoint(box.x + box.width/2,box.y + box.height/2))
    }), 'Recipient must be reachable at ' + width)
    if (width === 320 && process.env.SHOTS) await a.screenshot({path: process.env.SHOTS + '/320-scroll.png'})
  }
  await a.setViewportSize({width:390,height:844})

  await a.getByRole('button',{name:'Додати витрату',exact:true}).click()
  const draft = a.getByRole('dialog',{name:'Додати витрату'})
  await draft.getByLabel('Сума',{exact:true}).fill('100')
  await draft.locator('.split-preview').getByText('33,33 ₴',{exact:true}).waitFor()
  await note(draft,/Залишок у 1 коп. покриваю Я/)
  await a.keyboard.press('Escape')
  await draft.waitFor({state:'hidden'})

  // Each payer is excluded while the other viewer shares the full amount.
  for (const [title,payerId,consumerId,uk,en] of [
    ['Owner excluded',created.room.participantId,b.participantId,'1 людина · без мене','1 person · excluding the payer'],
    ['Peer excluded',b.participantId,created.room.participantId,'1 людина · без платника','1 person · excluding me'],
  ]) {
    const {room} = await call(owner,path)
    await call(owner,path+'/expenses','POST',{description:title,amount:1200,payerId,consumerIds:[consumerId]},{
      'X-Membership-Version':String(room.membershipVersion),'X-Roster-Version':String(room.rosterVersion),
    })
    for (const [page,expected] of [[a,uk],[p,en]]) {
      const item = card(page,title)
      await item.locator('.expense-split-overview').getByText(expected,{exact:true}).waitFor()
      await item.locator('.expense-flow-direction').waitFor()
      assert.equal(await money(item.locator('.expense-flow-recipient .money')),'12₴')
    }
  }

  await a.getByRole('button',{name:/^Порахувати всі/}).click()
  await p.getByRole('button',{name:'Review settlement',exact:true}).click()
  const organizer = a.getByRole('dialog',{name:'Порахувати всі витрати?'})
  const member = p.getByRole('dialog',{name:'Settlement preview'})
  for (const [scope,copy] of [[organizer,ownCopy],[member,otherCopy]]) {
    const transfer = card(scope,'Owner rounded').locator('.expense-transfer-flow')
    const edges = await note(transfer,copy)
    assert.equal(edges.outerBorder,'1px')
    await transfer.locator('.expense-flow-direction').waitFor()
    const received = await transfer.locator('.expense-flow-recipient .money').first().textContent()
    assert.equal(received?.replace(/\s/gu,''),'66,66₴')
  }
  await p.keyboard.press('Escape')
  await member.waitFor({state:'hidden'})
  await organizer.getByRole('button',{name:'Підтвердити розрахунок'}).click()
  await organizer.waitFor({state:'hidden'})
  for (const [page,title,copy] of [[a,'Вже пораховані',ownCopy],[p,'Settled expenses',otherCopy]]) {
    await page.getByRole('button',{name:new RegExp('^'+title)}).click()
    const history = page.getByRole('dialog',{name:title,exact:true})
    await note(card(history,'Owner rounded'),copy)
    assert.equal(await money(card(history,'Owner rounded').locator('.expense-flow-recipient .money')), '66,66₴')
    assert.equal(await history.locator('.expense-edit').count(),0)
    assert.equal(await card(history,'Even split').locator('.expense-rounding-note').count(),0)
    await noPayerCost(history)
  }

  const marketRoom = await call(third, '/api/rooms', 'POST', { name: 'Market', displayName: 'Third' })
  const marketPath = '/api/rooms/' + marketRoom.room.id
  const consumers = [marketRoom.room.participantId]
  for (const displayName of ['Payer', 'Second', 'Last']) {
    const { id } = await call(third, marketPath + '/participants', 'POST', { displayName })
    consumers.push(id)
  }
  const { room: current } = await call(third, marketPath)
  await call(third, marketPath + '/expenses', 'POST', {
    description: 'Продукти з ринку', payerId: consumers[1], consumerIds: consumers, amount: 85000,
  }, { 'X-Membership-Version': String(current.membershipVersion), 'X-Roster-Version': String(current.rosterVersion) })
  const marketPage = await third.newPage()
  await marketPage.goto(runtime.origin + '/rooms/' + current.id)
  await marketPage.locator('.expense-card').first().waitFor()
  await noPayerCost(marketPage)
  const market = card(marketPage,'Продукти з ринку')
  assert.match(await market.locator('.expense-split').innerText(),/разом із платником/)
  assert.equal(await money(market.locator('.expense-flow-recipient .money')),'637,50₴')
  assert.equal(await market.locator('.expense-flow-senders li').count(),3)

  // A second currency and independent payer/consumer choices, including zero obligations.
  const euro = await call(peer,'/api/rooms','POST',{name:'Dinner',displayName:'Peer',currency:'EUR'})
  const roomPath = '/api/rooms/' + euro.room.id
  const me = euro.room.participantId
  const longName = 'Олександр🌿東京'.repeat(4)
  const others = []
  for (const displayName of [longName,'A','B','C','D','E']) {
    const {id} = await call(peer,roomPath+'/participants','POST',{displayName})
    others.push(id)
  }
  const {room} = await call(peer,roomPath)
  const [payer, guest] = others
  for (const [description,amount,payerId,consumerIds] of [
    ['Tiny',1,me,[me,payer,guest]],
    ['Solo',1200,me,[me]],
    ['Outside',1200,payer,[guest]],
    ['Pair',1200,payer,[payer,guest]],
    ['Two cents',10001,me,[payer,guest,others[2]]],
    ['Many',6000,payer,[me,...others.slice(1)]],
  ]) {
    await call(peer,roomPath+'/expenses','POST',{description,amount,payerId,consumerIds},{
      'X-Membership-Version':String(room.membershipVersion),'X-Roster-Version':String(room.rosterVersion),
    })
  }
  await p.goto(runtime.origin+'/rooms/'+euro.room.id)
  for (const [title,wording] of [['Tiny','No transfers needed'],['Solo','No transfer needed']]) {
    const item = card(p,title)
    await item.getByText(wording).waitFor()
    assert.equal(await item.locator('.expense-flow-direction').count(),0)
  }
  for (const [title,wording,received] of [
    ['Outside','excluding the payer','12€'],['Pair','including the payer','6€'],
    ['Two cents','excluding me','99,99€'],['Many','excluding the payer','60€'],
  ]) {
    const item = card(p,title)
    assert.ok((await item.locator('.expense-split').innerText()).includes(wording))
    assert.equal(await money(item.locator('.expense-flow-recipient .money')),received)
    await item.locator('.expense-flow-direction').waitFor()
  }
  await note(card(p,'Two cents'),/Rounding: 2 ct\. covered by me/)
  const many = card(p,'Many')
  assert.equal(await many.locator('.expense-flow-recipient-name').innerText(),longName)
  await p.setViewportSize({width:320,height:568})
  await checkCardFit(many)
  await many.locator('.show-shares').click()
  const people = many.getByRole('dialog')
  await people.waitFor()
  assert.equal(await people.getByRole('listitem').count(),6)
  await p.keyboard.press('Escape')
  await people.waitFor({state:'hidden'})
  await p.locator('html').evaluate(el => el.style.fontSize = '200%')
  assert.equal(await p.locator('html').evaluate(el => globalThis.getComputedStyle(el).fontSize),'32px')
  await checkCardFit(many)
  assert.ok(await p.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth))
  console.log('PASS UA mobile and EN desktop: shares, draft, transfer preview, history and three senders')
} finally {
  await browser.close()
  await runtime.close()
}
