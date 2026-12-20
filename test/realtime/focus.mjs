/* global document, window */
// Only a real desktop can supply this evidence. Do not dispatch focus or visibility events.
import assert from 'node:assert/strict'
import process from 'node:process'
import console from 'node:console'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { observeBrowser } from './browser-runner.mjs'
import { require, startRuntime, closeResources } from './runtime.mjs'

const { chromium, request } = require(process.env.SPLITPARTY_PLAYWRIGHT_PACKAGE ?? 'playwright-core')
const executable = process.env.SPLITPARTY_BROWSER_EXECUTABLE ?? (process.env['ProgramFiles(x86)']
  ? join(process.env['ProgramFiles(x86)'], 'Microsoft/Edge/Application/msedge.exe')
  : chromium.executablePath())

// Playwright 1.66 enables focus emulation on its own CDP session even with noDefaults.
// A second session can restore hasFocus() yet leave background tabs visible.
async function connect(directory, child) {
  let address
  for (let i = 0; i < 150 && !address; i++) {
    assert.ok(child.pid && child.exitCode === null && !child.signalCode, 'Headed browser exited before DevTools')
    const portFile = await readFile(join(directory, 'DevToolsActivePort'), 'utf8').catch(() => '')
    const [port, path] = portFile.split(/\r?\n/)
    if (port && path) address = 'ws://127.0.0.1:' + port + path
    else await pause(100)
  }
  assert.ok(address, 'Missing local DevTools endpoint')
  const socket = new globalThis.WebSocket(address)
  await once(socket, 'open', { signal: globalThis.AbortSignal.timeout(5000) })
  const transport = {
    send(message) {
      if (message.method === 'Emulation.setFocusEmulationEnabled') message.params.enabled = false
      socket.send(JSON.stringify(message))
    },
    close() { socket.close() },
  }
  socket.onmessage = event => transport.onmessage(JSON.parse(event.data))
  socket.onclose = () => transport.onclose()
  return chromium.connectOverCDP(transport, { noDefaults: true, timeout: 10000 })
}

async function until(predicate, label) {
  const end = Date.now() + 10000
  do {
    if (await predicate()) return
    await pause(50)
  } while (Date.now() < end)
  throw Error('Missing ' + label)
}

async function exercise(browser, runtime, peer) {
  const { origin, requests } = runtime
  const ctx = browser.contexts()[0]
  ctx.setDefaultTimeout(10000)
  const page = ctx.pages()[0]
  const cdp = await ctx.newCDPSession(page)
  const { windowId } = await cdp.send('Browser.getWindowForTarget')
  await cdp.send('Browser.setWindowBounds', { windowId, bounds: { left: 0, top: 30, width: 560, height: 650 } })
  const [other] = await Promise.all([
    ctx.waitForEvent('page'),
    cdp.send('Target.createTarget', { url: 'about:blank', newWindow: true, left: 580, top: 30, width: 560, height: 650 }),
  ])
  async function windowOf(tab) {
    const session = await ctx.newCDPSession(tab)
    return (await session.send('Browser.getWindowForTarget')).windowId
  }
  assert.notEqual(await windowOf(other), windowId)
  const post = async (api, path, guest, data) => {
    const headers = { Origin: origin }
    if (guest) headers['X-Expected-Guest-Id'] = guest
    const response = await api.post(origin + '/api/' + path, { headers, data })
    assert.ok(response.ok(), 'Fixture POST failed: ' + response.status())
    return response.json()
  }
  const guest = (await post(ctx.request, 'session')).guestId
  await page.bringToFront()
  await page.goto(origin)
  const available = count => page.locator('.creation-limit-counts').filter({ hasText: count + '/5' }).waitFor()
  await available(5)
  const limits = page.locator('.creation-limit-counts')
  await limits.filter({ hasText: '1/1' }).waitFor()
  await page.waitForFunction(() => document.hasFocus())
  await page.evaluate(() => {
    window.events = []
    for (const type of ['blur', 'focus']) window.addEventListener(type, e => {
      if (e.isTrusted) window.events.push([type, document.visibilityState])
    })
    document.addEventListener('visibilitychange', () => window.events.push(['visibility']))
  })
  await other.bringToFront()
  await other.waitForFunction(() => document.hasFocus() && !document.hidden)
  await page.waitForFunction(() => !document.hasFocus() && !document.hidden)
  const fixture = await post(ctx.request, 'rooms', guest, { name: 'Focus fixture', displayName: 'Owner' })
  await post(ctx.request, 'rooms/' + fixture.room.id + '/delete', guest)
  const before = requests.length
  await page.bringToFront()
  await available(4)
  await limits.getByRole('button').waitFor()
  assert.deepEqual(await page.evaluate(() => window.events), [['blur', 'visible'], ['focus', 'visible']])
  for (const path of ['/api/rooms/availability', '/api/rooms/allowance']) {
    assert.ok(requests.slice(before).some(r => r.path === path && r.status === 200), path)
  }
  console.log('PASS trusted blur/focus between visible windows, both limits refreshed 5/5 → 4/5')
  await other.close()

  const owner = (await post(peer, 'session')).guestId
  assert.ok(owner && guest && owner !== guest)
  const { room, joinCode } = await post(peer, 'rooms', owner, { name: 'Before', displayName: 'Owner' })
  await post(ctx.request, 'invitations/join', guest, { code: joinCode, displayName: 'Guest' })
  const path = '/api/rooms/' + room.id
  const sockets = async () => (await runtime.control(room.id, 'stats')).sockets
  let ready = 0, heartbeats = 0
  page.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
    if (payload === 'pong') {
      heartbeats++
      return
    }
    if (JSON.parse(payload).type === 'ready') ready++
  }))
  const start = requests.length
  await page.goto(origin + '/rooms/' + room.id)
  await until(async () => ready === 1 && await sockets() === 1, 'initial subscription')
  await runtime.control(room.id, 'repair')
  await until(() => heartbeats > 0, 'pong after repair')
  assert.equal(ready, 1)
  await page.getByRole('button', { name: 'Додати витрату', exact: true }).click()
  const draft = page.getByLabel('Назва витрати', { exact: true })
  await draft.fill('Unsent draft')
  await page.evaluate(() => {
    window.visibility = []
    document.addEventListener('visibilitychange', e => {
      if (e.isTrusted) window.visibility.push(document.visibilityState)
    })
  })
  const tab = await ctx.newPage()
  assert.equal(await windowOf(tab), windowId)
  await tab.bringToFront()
  await page.waitForFunction(() => document.hidden)
  await until(async () => await sockets() === 0, 'hidden socket disconnect')
  const state = await (await peer.get(origin + path)).json()
  await post(peer, 'rooms/' + room.id + '/rename', owner, {
    name: 'Missed update', actorVersion: state.room.membershipVersion, nameRevision: state.room.nameRevision,
  })
  assert.equal(await sockets(), 0)
  const resume = requests.length
  await page.bringToFront()
  await page.waitForFunction(() => document.hasFocus() && !document.hidden)
  await until(async () => ready === 2 && await sockets() === 1, 'single reauthorized subscription')
  await page.locator('h1').filter({ hasText: 'Missed update' }).waitFor()
  assert.equal(await draft.inputValue(), 'Unsent draft')
  assert.deepEqual(await page.evaluate(() => window.visibility), ['hidden', 'visible'])
  assert.ok(requests.slice(resume).some(r => r.path.startsWith(path + '/expenses?') && r.status === 200))
  assert.equal(requests.slice(start).filter(r => r.path === path + '/live' && r.status === 101).length, 2)
  const writes = requests.slice(start).filter(r => r.method !== 'GET')
  assert.ok(writes.length === 1 && writes[0].path === path + '/rename' && writes[0].status === 200)
  assert.equal(ready, 2)
  console.log('PASS trusted hidden → visible, subscriptions 1 → 0 → 1, missed rename, draft intact, no duplicate writes')
}

const dir = await mkdtemp(join(tmpdir(), 'splitparty-focus-'))
const child = spawn(executable, ['--user-data-dir=' + dir, '--remote-debugging-port=0', '--lang=uk-UA',
  '--disable-backgrounding-occluded-windows', '--no-first-run', '--no-default-browser-check', '--disable-features=Translate,msEdgeTranslate,msEdgeFirstRunExperience',
  'about:blank'], { stdio: 'ignore' })
const closed = new Promise(resolve => child.once('close', resolve))
const stop = new globalThis.AbortController()
const interrupt = () => stop.abort(new Error('Native acceptance interrupted'))
child.once('error', error => stop.abort(error))
const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
for (const name of signals) process.on(name, interrupt)
let browser, runtime, peer, checkErrors, failure
try {
  browser = await connect(dir, child)
  checkErrors = observeBrowser(browser)
  runtime = await startRuntime(undefined, stop.signal)
  peer = await request.newContext()
  stop.signal.throwIfAborted()
  await Promise.race([exercise(browser, runtime, peer), once(stop.signal, 'abort').then(() => stop.signal.throwIfAborted())])
} catch (error) {
  failure = error
} finally {
  await closeResources({
    runtime: () => runtime?.close(),
    peer: () => peer?.dispose(),
    browser: async () => {
      if (browser) void browser.newBrowserCDPSession().then(session => session.send('Browser.close')).catch(() => {})
      if (await Promise.race([closed.then(() => false), pause(2500, true, { ref: false })])) child.kill('SIGKILL')
      await closed
      await rm(dir, { recursive: true, force: true, maxRetries: 4 })
    },
  }, failure).finally(() => {
    for (const name of signals) process.off(name, interrupt)
  })
}
stop.signal.throwIfAborted()
checkErrors()
