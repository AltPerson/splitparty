// DOM integration, not a rendered-browser/native-window acceptance claim.
// Uses the real frontend bundle, separate cookie/cache realms and the local Worker/D1/DO.
// Install jsdom as an optional test tool, or set SPLITPARTY_DOM_PACKAGE to its package directory.
import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { join } from 'node:path'
import { URL } from 'node:url'
import process from 'node:process'
import console from 'node:console'
import { financeHeaders, runReport, source, require } from './runtime.mjs'

const { JSDOM, CookieJar, VirtualConsole } = require(process.env.SPLITPARTY_DOM_PACKAGE ?? 'jsdom')
const { build } = require('esbuild')
const NativeSocket = require('ws')
let bundle
async function setup() {
  bundle = (await build({ entryPoints: [join(source, 'src/main.tsx')], bundle: true, write: false,
    format: 'iife', platform: 'browser', jsx: 'automatic', loader: { '.css': 'empty', '.svg': 'dataurl', '.webp': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env.VITE_LANGUAGE_PREVIEW': 'undefined' } })).outputFiles[0].text
}

await runReport(async (runtime, _, local) => {
  const { origin, db } = runtime
  const contexts = []
  const checks = []
  const errors = []
  const { fetch, Headers } = globalThis

  async function until(predicate, label, timeout = 7000) {
    const deadline = Date.now() + timeout
    do { if (await predicate()) return; await pause(20) } while (Date.now() < deadline)
    throw new Error('Timed out: ' + label)
  }
  async function call(actor, path, method = 'GET', data, extra = {}) {
    const response = await fetch(origin + path, { method,
      headers: { Origin: origin, 'Content-Type': 'application/json', ...financeHeaders(method, path),
        ...(actor ? { Cookie: actor.cookie, 'X-Expected-Guest-Id': actor.id } : {}), ...extra },
      ...(data !== undefined ? { body: JSON.stringify(data) } : {}) })
    const text = await response.text()
    assert.ok(response.ok, method + ' ' + path + ': ' + response.status + ' ' + text)
    return { body: text ? JSON.parse(text) : null, cookie: response.headers.get('set-cookie')?.split(';')[0] }
  }
  async function actor() {
    const { body, cookie } = await call(null, '/api/session', 'POST')
    return { id: body.guestId, cookie }
  }
  function mount(path, identity) {
    const jar = new CookieJar()
    if (identity) jar.setCookieSync(identity.cookie + '; Path=/; HttpOnly', origin)
    const vc = new VirtualConsole()
    vc.on('jsdomError', error => { if (!error.message.includes('navigation')) errors.push(error.message) })
    const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
      url: origin + path, runScripts: 'outside-only', pretendToBeVisual: true, cookieJar: jar, virtualConsole: vc,
    })
    const w = dom.window
    const requests = []
    const sockets = []
    let release
    let hold = false
    const tab = { dom, w, requests, sockets, held: false,
      holdNextOverview() { hold = true }, release() { release?.(); release = undefined },
      text: () => w.document.body.textContent,
      focus: () => w.dispatchEvent(new w.Event('focus')),
      visible(value) {
        Object.defineProperty(w.document, 'visibilityState', { configurable: true, value: value ? 'visible' : 'hidden' })
        w.document.dispatchEvent(new w.Event('visibilitychange'))
      },
      close() {
        tab.visible(false)
        for (const socket of sockets) socket.terminate()
        dom.window.close()
      },
    }
    w.AbortController = globalThis.AbortController
    w.AbortSignal = globalThis.AbortSignal
    w.Headers = globalThis.Headers
    w.TextEncoder = globalThis.TextEncoder
    w.TextDecoder = globalThis.TextDecoder
    w.scrollTo = () => {}
    // jsdom does not implement layout or element scrolling.
    w.Element.prototype.scrollIntoView = () => {}
    w.Element.prototype.scrollTo ??= () => {}
    // JSDOM has no CSS animation engine; exercise the supported reduced-motion close path.
    w.matchMedia = query => ({ matches: query === '(prefers-reduced-motion: reduce)', addEventListener() {}, removeEventListener() {} })
    w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} }
    w.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', '') }
    w.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open'); this.dispatchEvent(new w.Event('close')) }
    w.fetch = async (input, init = {}) => {
      const url = new URL(input, origin)
      const headers = new Headers(init.headers)
      const cookie = jar.getCookieStringSync(origin)
      if (cookie) headers.set('Cookie', cookie)
      if (init.method && init.method !== 'GET') headers.set('Origin', origin)
      const response = await fetch(url, { ...init, headers })
      for (const cookie of response.headers.getSetCookie()) jar.setCookieSync(cookie, origin)
      requests.push({ path: url.pathname + url.search, method: init.method ?? 'GET', status: response.status })
      if (hold && url.pathname.endsWith('/expenses') && url.searchParams.get('include') === 'active' && (!init.method || init.method === 'GET')) {
        hold = false; tab.held = true
        await new Promise(resolve => { release = resolve })
      }
      return response
    }
    w.WebSocket = class extends NativeSocket {
      constructor(url, protocols) {
        super(url, protocols, { headers: { Origin: origin, Cookie: jar.getCookieStringSync(origin) } })
        sockets.push(this)
        this.on('error', error => { tab.lastSocketError = error.message })
      }
    }
    contexts.push(tab)
    w.eval(bundle)
    return tab
  }
  function button(tab, name, scope = tab.w.document) {
    const found = [...scope.querySelectorAll('button')].find(node =>
      node.textContent.trim() === name || node.getAttribute('aria-label') === name)
    assert.ok(found, 'Missing button: ' + name)
    return found
  }
  function input(tab, label) {
    const node = [...tab.w.document.querySelectorAll('label')].find(node => node.textContent.trim().startsWith(label))
    const input = node && (node.htmlFor ? tab.w.document.getElementById(node.htmlFor) : node.querySelector('input'))
    assert.ok(input, 'Missing input: ' + label)
    return input
  }
  function fill(tab, label, value) {
    const element = input(tab, label)
    Object.getOwnPropertyDescriptor(tab.w.HTMLInputElement.prototype, 'value').set.call(element, value)
    element.dispatchEvent(new tab.w.Event('input', { bubbles: true }))
  }

  local.clients = () => { for (const tab of contexts) { tab.release(); tab.close() } }
  try {
    const landing = mount('/')
    await until(() => landing.text().includes('5/5'), 'initial global quota')
    const owner = await actor(), member = await actor()
    const { body: created } = await call(owner, '/api/rooms', 'POST', { name: 'Live DOM', displayName: 'Owner' })
    const room = created.room.id, path = '/api/rooms/' + room
    await call(member, '/api/invitations/join', 'POST', { token: created.invitationUrl.split('#')[1], displayName: 'Member' })
    assert.ok(landing.text().includes('5/5'), 'Fixture should reproduce stale landing before focus')
    landing.focus()
    await until(() => landing.text().includes('4/5'), 'simulated focus with unchanged visibility')
    checks.push('global quota refresh on window focus event with document still visible')

    const a = mount('/rooms/' + room, owner), b = mount('/rooms/' + room, member)
    await until(() => a.text().includes('Live DOM') && b.text().includes('Live DOM') &&
      a.sockets.some(socket => socket.readyState === 1) && b.sockets.some(socket => socket.readyState === 1), 'independent live room subscriptions')
    await pause(500)
    const intent = async () => {
      const { body } = await call(owner, path)
      return { 'X-Membership-Version': String(body.room.membershipVersion), 'X-Roster-Version': String(body.room.rosterVersion) }
    }
    await call(owner, path + '/participants', 'POST', { displayName: 'Reserved sync' })
    await until(() => a.text().includes('3/15') && b.text().includes('3/15'), 'live roster count')
    checks.push('new profile updates both room rosters without a wake event')
    const people = (await call(owner, path)).body.participants.map(person => person.id)
    const fields = { description: 'Realtime supper', amount: 12300, payerId: created.room.participantId, consumerIds: people }
    button(b, 'Додати витрату').click()
    await until(() => b.w.document.querySelector('dialog[open]'), 'open draft')
    fill(b, 'Назва витрати', 'My kept draft'); fill(b, 'Сума', '17,50')
    await pause(30)
    const { body: saved } = await call(owner, path + '/expenses', 'POST', fields, await intent())
    await until(() => a.text().includes('Realtime supper') && b.text().includes('Realtime supper'), 'push add to both contexts without focus/reload')
    assert.equal(input(b, 'Назва витрати').value, 'My kept draft')
    assert.equal(input(b, 'Сума').value, '17,50')
    // The summary shows the smallest percentage. Keep the exact counts open
    // on the other viewer while the member continues editing the same draft.
    assert.ok(b.text().includes('Ліміти кімнати · 98%'))
    a.w.document.querySelector('button.room-limits').click()
    const showsCount = label => [...a.w.document.querySelectorAll('dialog[open] .expense-rule-count')]
      .some(node => node.textContent === label)
    await until(() => showsCount('Вільно 49 із 50') && showsCount('Вільно 59 із 60'), 'slot and addition counts')
    checks.push('cross-context saved add, usage update and open draft preservation')

    const { body: edited } = await call(owner, path + '/expenses/' + saved.expense.id, 'PATCH',
      { ...fields, description: 'Edited supper', amount: 15000, expectedRevision: saved.expense.revision }, await intent())
    await until(() => b.text().includes('Edited supper') && !b.text().includes('Realtime supper'), 'push edit')
    const { body: temp } = await call(owner, path + '/expenses', 'POST', { ...fields, description: 'Remove me' }, await intent())
    await until(() => b.text().includes('Remove me'), 'temporary expense')
    await call(owner, path + '/expenses/' + temp.expense.id, 'DELETE', { expectedRevision: temp.expense.revision }, await intent())
    await until(() => !b.text().includes('Remove me'), 'push delete')
    checks.push('external edit and delete refresh the list without clearing draft')

    b.holdNextOverview(); b.focus()
    await until(() => b.held, 'hold old snapshot response')
    await call(owner, path + '/expenses', 'POST', { ...fields, description: 'During read' }, await intent())
    await pause(350)
    b.release()
    await until(() => b.text().includes('During read'), 'trailing read after event during previous GET')
    checks.push('signal while an older GET is in flight eventually reads the committed change')

    const dropped = await call(owner, path + '/expenses', 'POST', { ...fields, description: 'Repair supper' },
      { ...await intent(), 'X-Test-Drop-Notify': '1' })
    await pause(300)
    assert.ok(!b.text().includes('Repair supper'), 'The lost-notify fixture did not stay stale')
    await runtime.control(room, 'repair')
    await until(() => b.text().includes('Repair supper'), 'room-level repair after dropped notification')
    assert.equal(await db.prepare('SELECT count(*) AS n FROM expenses WHERE id=?').bind(dropped.body.expense.id).first('n'), 1)
    assert.equal(input(b, 'Назва витрати').value, 'My kept draft')
    checks.push('lost notification repaired from D1 without duplicate writes')

    await pause(500)
    const beforeIdle = b.requests.length
    await pause(1500)
    assert.equal(b.requests.length, beforeIdle, 'Idle room unexpectedly polled HTTP')
    b.visible(false)
    await until(() => b.sockets.every(socket => socket.readyState !== 1), 'hidden subscription closes')
    await call(owner, path + '/expenses', 'POST', { ...fields, description: 'While hidden' }, await intent())
    b.visible(true)
    await until(() => b.text().includes('While hidden'), 'visible reconnect resync')
    checks.push('idle has no HTTP polling; hidden teardown and visible resync preserve draft')

    let lastFilled
    const occupied = (await call(owner, path + '/expenses?include=active')).body.expenses.length
    for (let i = occupied; i < 50; i++) {
      lastFilled = (await call(owner, path + '/expenses', 'POST',
        { ...fields, description: 'Capacity ' + i }, await intent())).body.expense
    }
    await until(() => button(b, 'Зберегти витрату').disabled &&
      b.text().includes('Ліміт вичерпано · 0%') && showsCount('Вільно 0 із 50'), 'external last slot blocks draft')
    assert.equal(input(b, 'Назва витрати').value, 'My kept draft')
    await call(owner, path + '/expenses/' + lastFilled.id, 'DELETE', { expectedRevision: lastFilled.revision }, await intent())
    await until(() => !button(b, 'Зберегти витрату').disabled, 'released slot enables same draft')
    button(b, 'Зберегти витрату').click()
    await until(() => !b.w.document.querySelector('dialog[open]') && b.text().includes('My kept draft'), 'one explicit save after released slot')
    assert.equal(b.requests.filter(request => request.method === 'POST' && request.path === path + '/expenses').length, 1)
    assert.equal(await db.prepare('SELECT count(*) AS n FROM expenses WHERE room_id=? AND description=?')
      .bind(room, 'My kept draft').first('n'), 1)
    checks.push('50→49 slots preserves draft, enables save and commits exactly one explicit POST')
    await call(owner, path + '/expenses/' + dropped.body.expense.id, 'DELETE',
      { expectedRevision: dropped.body.expense.revision }, await intent())
    await until(() => b.text().includes('Ліміти закінчуються · 2%') && showsCount('Вільно 1 із 50'), 'free slot for final draft')
    button(b, 'Додати витрату').click()
    await until(() => b.w.document.querySelector('dialog[open]'), 'second draft')
    fill(b, 'Назва витрати', 'Final draft'); fill(b, 'Сума', '17,50')
    const direct = mount('/rooms/' + room + '/settlements', member)
    await until(() => direct.w.document.querySelector('dialog[open]') && direct.sockets.some(socket => socket.readyState === 1), 'direct active calculation subscription')
    await pause(500)
    const calculationReads = direct.requests.filter(request => request.path.includes('/calculations')).length
    const current = (await call(owner, path + '/expenses?include=active')).body
    assert.ok(current.expenses.some(expense => expense.id === edited.expense.id))
    await call(owner, path + '/settlements', 'POST', { confirmed: true,
      selection: current.expenses.map(expense => ({ expenseId: expense.id, expectedRevision: expense.revision })) }, await intent())
    await until(() => button(b, 'Зберегти витрату').disabled, 'external final disables open draft save')
    await until(() => b.text().includes('Фінальний підрахунок уже збережено'), 'external final reaches draft')
    assert.equal(input(b, 'Назва витрати').value, 'Final draft')
    assert.equal(b.requests.filter(request => request.method !== 'GET').length, 1, 'Participant issued an implicit mutation')
    await until(() => direct.requests.filter(request => request.path.includes('/calculations')).length > calculationReads,
      'direct calculation refreshed after final')
    await until(() => direct.text().includes('Мені переказати') && !direct.text().includes('Ще немає підтверджених сум'),
      'direct calculation renders the confirmed result')
    assert.equal((await call(member, path + '/calculations')).body.hasFinalized, true)
    checks.push('external final blocks save while preserving draft and never submits implicitly')
    checks.push('direct active personal calculation view receives finalization without a room page')

    await call(owner, path + '/delete', 'POST')
    await until(() => !b.text().includes('My kept draft') && !b.w.document.querySelector('dialog[open]'), 'deleted room exits active UI')
    await until(async () => (await runtime.control(room, 'stats')).alarm === null, 'no repair after terminal deletion')
    checks.push('manual deletion closes live views and stops the room alarm')
    assert.deepEqual(errors, [])
    return { status: 'PASS', kind: 'DOM integration; rendered browser and native focus NOT TESTED',
      migrations: runtime.migrations, checks, http: runtime.requests.length }
  } catch (error) {
    console.error('DOM check failed', { errors: errors.length, checksCompleted: checks.length,
      contexts: contexts.map(tab => ({ sockets: tab.sockets.map(socket => socket.readyState), requests: tab.requests.length })) })
    throw error
  }
}, setup)
