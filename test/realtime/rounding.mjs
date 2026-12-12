// Build with VITE_LANGUAGE_PREVIEW=1 first. Uses disposable local Worker/D1/DO.
import assert from 'node:assert/strict'
import { URL } from 'node:url'
import process from 'node:process'
import console from 'node:console'
import { require, startRuntime } from './runtime.mjs'

const { chromium } = require(process.env.SPLITPARTY_PLAYWRIGHT_PACKAGE ?? 'playwright')
const browser = await chromium.launch(process.env.SPLITPARTY_BROWSER_CHANNEL
  ? { channel: process.env.SPLITPARTY_BROWSER_CHANNEL } : {})
const runtime = await startRuntime()
const payerCostLabel = /Моя витрата|Витрата платника|My cost|Payer’s cost/

async function call(context, path, method = 'GET', data, intent = {}) {
  const response = await context.request.fetch(runtime.origin + path, { method,
    headers: { Origin: runtime.origin, 'X-SplitParty-Finance': 'expense-allocation-v4', ...intent },
    ...(data === undefined ? {} : { data }),
  })
  assert.ok(response.ok(), method + ' ' + path + ': ' + response.status() + ' ' + await response.text())
  return response.json()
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
  const third = await browser.newContext()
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
  for (const [page,title,copy] of [[a,'Peer rounded',ownCopy],[p,'Owner rounded',otherCopy]]) {
    const shares = card(page,title).locator('.expense-shares')
    await shares.locator('.share-list li strong').first().waitFor()
    assert.deepEqual((await shares.locator('.share-list li strong').allTextContents()).map(value => value.replace(/\s/gu,'')),
      ['33,33₴','33,33₴','33,33₴'])
    await note(shares,copy)
    assert.equal(await card(page,'Even split').locator('.expense-rounding-note').count(),0)
  }

  await a.getByRole('button',{name:'Додати витрату',exact:true}).click()
  const draft = a.getByRole('dialog',{name:'Додати витрату'})
  await draft.getByLabel('Сума',{exact:true}).fill('100')
  await draft.locator('.split-preview').getByText('33,33 ₴',{exact:true}).waitFor()
  await note(draft,/Залишок у 1 коп. покриваю Я/)
  await a.keyboard.press('Escape')
  await draft.waitFor({state:'hidden'})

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
    assert.equal(await card(history,'Even split').locator('.expense-rounding-note').count(),0)
    await noPayerCost(history)
  }

  await a.goto(runtime.origin+'/#expenses')
  await a.locator('.expense-card').first().waitFor()
  await noPayerCost(a)
  console.log('PASS UA mobile and EN desktop: shares, draft, transfer preview, history and demo')
} finally {
  await browser.close()
  await runtime.close()
}
