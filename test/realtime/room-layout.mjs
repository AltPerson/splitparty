// Build with VITE_LANGUAGE_PREVIEW=1 first. Uses disposable local Worker/D1/DO.
import assert from 'node:assert/strict'
import { URL } from 'node:url'
import process from 'node:process'
import console from 'node:console'
import { financeHeaders, require, startRuntime } from './runtime.mjs'

const { chromium } = require(process.env.SPLITPARTY_PLAYWRIGHT_PACKAGE ?? 'playwright')
const browser = await chromium.launch(process.env.SPLITPARTY_BROWSER_CHANNEL
  ? { channel: process.env.SPLITPARTY_BROWSER_CHANNEL } : {})
const runtime = await startRuntime(process.env.BASELINE_ASSETS)

const luminance = (color) => color.match(/\d+/g).slice(0, 3).map(Number)
  .map((channel) => channel / 255)
  .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4)
  .reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0)
const contrast = (foreground, background) => {
  const [low, high] = [luminance(foreground), luminance(background)].sort((a, b) => a - b)
  return (high + 0.05) / (low + 0.05)
}

async function checkLimitPill(page, label, percent, detail) {
  const button = page.getByRole('button', { name: label + ' · ' + percent + '%' })
  await button.waitFor()
  assert.ok(await page.getByRole('button', {name: /Найменший залишок серед лімітів кімнати|Lowest remaining room quota/}).isVisible())
  await page.evaluate(() => globalThis.document.fonts.ready)
  const badge = button.locator('.room-limits-percent')
  assert.equal(await badge.textContent(), percent + '%')
  const { bg, ink, fill, text, weight } = await badge.evaluate(el => {
    const pill = globalThis.getComputedStyle(el.parentElement)
    const chip = globalThis.getComputedStyle(el)
    return { bg: pill.backgroundColor, ink: pill.color, fill: chip.backgroundColor, text: chip.color, weight: chip.fontWeight }
  })
  assert.ok(Number(weight) >= 700)
  assert.ok(contrast(ink, bg) >= 4.5 && contrast(text, fill) >= 4.5 && contrast(fill, bg) >= 3)
  const [r, , b] = bg.match(/\d+/g).map(Number)
  assert.ok(percent > 20 ? b > r : r > b)
  assert.ok(percent === 0 ? luminance(bg) < 0.2 : luminance(bg) > 0.6)
  console.log(label, percent, 'contrast', contrast(ink, bg).toFixed(2), contrast(text, fill).toFixed(2))

  await page.locator('.room-invite-action').focus()
  await page.keyboard.press('Tab')
  assert.ok(await button.evaluate(el => el.matches(':focus-visible') && globalThis.getComputedStyle(el).outlineStyle !== 'none'))
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog', { name: /Доступні ліміти|Available limits/ })
  await dialog.getByText(detail, {exact: true}).waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({state: 'hidden'})
  await page.locator('.room-limits:focus').waitFor()
  await button.blur()
}

async function checkLimitZoom(page, state) {
  await page.setViewportSize({width: 320, height: 568})
  const root = page.locator('html')
  await root.evaluate(el => el.style.fontSize = '200%')
  assert.equal(await root.evaluate(el => globalThis.getComputedStyle(el).fontSize), '32px')
  await checkLimitFit(page, state + '-zoom')
  await root.evaluate(el => el.style.fontSize = '')
}

async function checkLimitFit(page, state) {
  const heading = page.locator('.expense-group-heading')
  const pill = heading.locator('.room-limits')
  await pill.scrollIntoViewIfNeeded()
  assert.ok(await pill.evaluate(el => {
    const rect = el.getBoundingClientRect()
    const title = el.parentElement.querySelector('.expense-heading-count').getBoundingClientRect()
    return el.ownerDocument.documentElement.scrollWidth <= globalThis.innerWidth &&
      rect.height >= 44 && rect.left >= 0 && rect.right <= globalThis.innerWidth &&
      (rect.bottom <= title.top || title.right <= rect.left) &&
      [...el.children].filter(child => !child.classList.contains('sr-only')).every(child => {
        const box = child.getBoundingClientRect()
        return box.left >= rect.left && box.right <= rect.right && box.top >= rect.top && box.bottom <= rect.bottom
      })
  }), 'Limits control must fit beside or above the heading: ' + state)
  if (process.env.SHOTS) await heading.screenshot({path: process.env.SHOTS + '/' + state + '.png'})
}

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

try {
  const owner = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'uk-UA', reducedMotion: 'reduce' })
  const peer = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US', reducedMotion: 'reduce' })
  const third = await browser.newContext()
  await Promise.all([owner,peer,third].map(context => call(context,'/api/session','POST')))
  const created = await call(owner,'/api/rooms','POST',{name:'Вечеря',displayName:'Влад'})
  const path = '/api/rooms/' + created.room.id
  const token = new URL(created.invitationUrl).hash.slice(1)
  const b = await call(peer,'/api/invitations/join','POST',{token,displayName:'Оля'})
  const c = await call(third,'/api/invitations/join','POST',{token,displayName:'Ігор'})
  const fields = { payerId:created.room.participantId, consumerIds:[created.room.participantId,b.participantId,c.participantId] }
  async function add(actor, description, amount) {
    const {room} = await call(actor,path)
    await call(actor,path+'/expenses','POST',{...fields,description,amount},{
      'X-Membership-Version':String(room.membershipVersion),'X-Roster-Version':String(room.rosterVersion),
    })
  }

  const sizes = [[320,568],[360,640],[390,844],[430,932],[844,390],[433,800],[600,900],[768,1024],[1024,768],[1280,800],[1920,1080]]
  const baseline = Boolean(process.env.BASELINE_ASSETS)
  const page = await owner.newPage()
  page.setDefaultTimeout(8000)
  const url = runtime.origin + '/rooms/' + created.room.id
  await page.goto(url)
  await page.locator('.live-room-people').waitFor()
  if (!baseline) {
    await checkLimitPill(page, 'Ліміти кімнати', 100, 'Вільно 50 із 50')
    await page.locator('.room-invite-action').click()
    await page.getByRole('dialog', { name: 'Запросити друзів' }).waitFor()
    await page.keyboard.press('Escape')
    await page.getByRole('dialog').waitFor({state: 'hidden'})
  }
  for (const [i, title] of ['Піца', 'Кава', 'Таксі'].entries()) {
    await add(owner, title, 30000)
    await page.getByText(title, {exact:true}).first().waitFor()
    if (!i && !baseline) await page.getByText('Ліміти кімнати · 98%').waitFor()
  }
  await page.evaluate(() => globalThis.document.fonts.ready)
  await page.locator('.room-join-actions button:focus').evaluateAll(nodes => nodes.forEach(node => node.blur()))
  const idle = runtime.requests.length
  await page.waitForTimeout(3000)
  assert.equal(runtime.requests.length - idle, 0, 'An idle room should not send requests')
  const list = page.locator('.pending-expense-list')
  for (const [width,height] of sizes) {
    await page.setViewportSize({width,height})
    await page.waitForTimeout(180)
    const metrics = await list.evaluate(el => {
      const rect = el.getBoundingClientRect()
      const actions = el.ownerDocument.querySelector('.expense-group-action').getBoundingClientRect()
      const main = el.closest('main').getBoundingClientRect()
      return {
        visible: Math.round(Math.min(globalThis.innerHeight, main.bottom, rect.bottom, actions.top) - rect.top),
        top: Math.round(rect.top), bottom: Math.round(rect.bottom), actions: Math.round(actions.bottom),
        overflow: el.ownerDocument.documentElement.scrollWidth - globalThis.innerWidth,
      }
    })
    console.log(width, metrics)
    if (process.env.SHOTS) await page.screenshot({path: process.env.SHOTS+'/'+width+'.png'})
    if (!baseline) {
      assert.ok(metrics.overflow <= 0)
      const art = await page.locator('.live-room-heading .gathering-art').boundingBox()
      const invite = page.locator('.room-invite-action')
      const button = await invite.boundingBox()
      assert.ok(button, 'Invite must be visible at ' + width)
      if (art) {
        // The illustration ignores pointer events, so a successful click alone misses overlap.
        assert.ok(art.y + art.height <= button.y, 'Artwork overlaps Invite at ' + width)
      }
      const accessible = await invite.evaluate(el => {
        const { left, right, top, bottom } = el.getBoundingClientRect()
        return [left + 10, (left + right) / 2, right - 10].every(x =>
          [top + 10, (top + bottom) / 2, bottom - 10].every(y =>
            el.contains(el.ownerDocument.elementFromPoint(x, y))))
      })
      assert.ok(accessible, 'Invite hit area obstructed at ' + width)
      const pill = await page.locator('.room-limits').boundingBox()
      const heading = await page.locator('.expense-heading-count').boundingBox()
      if (width <= 360) {
        assert.ok(pill.y + pill.height <= heading.y)
        assert.ok(Math.abs(pill.width - heading.width) < 1)
      }
      await checkLimitFit(page, 'normal-' + width)
      if (width >= 390) assert.ok(Math.abs(pill.y + pill.height/2 - heading.y - heading.height/2) < 1)
      if (height > 480) assert.ok(metrics.actions <= height)
      await list.locator('li.expense-card').last().evaluate(el => el.scrollIntoView({block:'end',behavior:'instant'}))
      const last = await list.locator('li.expense-card').last().boundingBox()
      const actions = await page.locator('.expense-group-action').boundingBox()
      assert.ok(last.y + last.height <= actions.y + 1)
      await list.evaluate(el => el.scrollTop = 0)
      await page.evaluate(() => globalThis.scrollTo(0,0))
    }
  }
  if (!baseline) {
    await checkLimitZoom(page, 'normal')
    await page.setViewportSize({width: 1280, height: 800})
    await page.locator('.live-room-people').click()
    const people = page.getByRole('dialog', { name:'Люди' })
    await people.getByRole('button',{name:'Додати людину'}).click()
    await people.getByRole('textbox').fill('New guest')
    await people.getByRole('button',{name:'Додати',exact:true}).click()
    await people.getByText('New guest',{exact:true}).waitFor()
    await page.keyboard.press('Escape')
    await page.getByText('4/15').waitFor()
    const member = await peer.newPage()
    await member.goto(url)
    await member.getByRole('button',{name:'Review settlement'}).waitFor()
    await checkLimitPill(member, 'Room limits', 94, '47 of 50 available')
    assert.equal(await member.locator('.history-entry, .calculations-entry').count(),0)
    await member.setViewportSize({width: 320, height: 568})
    await member.addStyleTag({content: '.room-topbar {padding-top: 24px} .language-footer {padding-bottom: 34px}'})
    const {room} = await call(owner, path)
    const longName = 'Weekend with friends at the lake and a picnic'
    await call(owner, path + '/rename', 'POST', {name: longName, actorVersion: room.membershipVersion, nameRevision: room.nameRevision})
    await member.getByRole('heading',{name:longName}).waitFor()
    for (let i = 5; i <= 15; i++) {
      await call(owner,path+'/participants','POST',{displayName:'Long participant display name '+i})
    }
    await member.getByText('15/15').waitFor()
    await member.locator('.live-room-people').click()
    await member.getByRole('dialog',{name:'People'}).waitFor()
    assert.equal(await member.getByRole('button',{name:'Add a person'}).count(),0)
    await member.keyboard.press('Escape')
    await member.getByRole('dialog').waitFor({state:'hidden'})
    await member.getByRole('button',{name:'Invite friends'}).waitFor()
    assert.ok(await member.evaluate(() => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth))
    await page.close()
    await member.close()
    async function checkUkrainianLimits(label, percent, remaining) {
      const mobile = await owner.newPage()
      await mobile.setViewportSize({width: 320, height: 568})
      await mobile.goto(url)
      await checkLimitPill(mobile, label, percent, 'Вільно ' + remaining + ' із 50')
      await checkLimitFit(mobile, 'uk-' + percent)
      await checkLimitZoom(mobile, 'uk-' + percent)
      await mobile.close()
    }
    for (let i = 4; i <= 40; i++) await add(owner,'Dinner '+i,15000)
    await checkUkrainianLimits('Ліміти закінчуються', 20, 10)
    const low = await peer.newPage()
    await low.goto(url)
    await checkLimitPill(low, 'Limits running low', 20, '10 of 50 available')
    await checkLimitFit(low, 'low')
    await checkLimitZoom(low, 'low')
    await low.close()
    for (let i = 41; i <= 50; i++) await add(owner,'Dinner '+i,15000)
    await checkUkrainianLimits('Ліміт вичерпано', 0, 0)
    const full = await peer.newPage()
    full.setDefaultTimeout(8000)
    await full.setViewportSize({width:320,height:568})
    await full.goto(url)
    await checkLimitPill(full, 'A limit exhausted', 0, '0 of 50 available')
    await checkLimitFit(full, 'exhausted')
    assert.ok(await full.getByRole('button',{name:'Add an expense'}).isDisabled())
    await checkLimitZoom(full, 'exhausted')
    await full.close()
    const { expenses } = await call(owner, path + '/expenses?include=active')
    const current = await call(owner, path)
    await call(owner, path + '/settlements', 'POST', {
      confirmed: true, selection: expenses.map(expense => ({ expenseId: expense.id, expectedRevision: expense.revision })),
    }, { 'X-Membership-Version': String(current.room.membershipVersion), 'X-Roster-Version': String(current.room.rosterVersion) })
    await runtime.db.prepare('UPDATE rooms SET closed_at = unixepoch() WHERE id = ?').bind(created.room.id).run()
    const archived = await peer.newPage()
    archived.setDefaultTimeout(8000)
    await archived.goto(url)
    await archived.getByRole('button',{name:'Expense history'}).waitFor()
    await archived.getByRole('button',{name:'My balances'}).waitFor()
    assert.equal(await archived.locator('.room-invite-action, .room-limits').count(), 0)
  }
} finally {
  await browser.close()
  await runtime.close()
}
