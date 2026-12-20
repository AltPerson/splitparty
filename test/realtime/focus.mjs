/* global document, window */
// Headed native Edge/Chromium with focus emulation disabled; no synthetic DOM events.
import assert from 'node:assert/strict'
import process from 'node:process'
import console from 'node:console'
import { spawn } from 'node:child_process'
import {mkdtemp,readFile,rm,mkdir,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join,dirname,basename,resolve} from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { require, startRuntime } from './runtime.mjs'

const {chromium} = require(process.env.SPLITPARTY_PLAYWRIGHT_PACKAGE ?? 'playwright')
const edge = process.env.SPLITPARTY_BROWSER_EXECUTABLE ?? (process.env['ProgramFiles(x86)']
  ? join(process.env['ProgramFiles(x86)'],'Microsoft/Edge/Application/msedge.exe')
  : chromium.executablePath())
const server = await startRuntime()
try {
  for (const separate of [false,true]) {
    const dir = await mkdtemp(join(tmpdir(),'splitparty-focus-'))
    await mkdir(join(dir,'Default'))
    await writeFile(join(dir,'Default','Preferences'),JSON.stringify({translate:{enabled:false},intl:{accept_languages:'uk,en-US,en'}}))
    const ext = join(dir,'driver')
    await mkdir(ext)
    await writeFile(join(ext,'manifest.json'),JSON.stringify({manifest_version:3,name:'SplitParty local focus fixture',version:'1.0',permissions:['tabs'],background:{service_worker:'driver.js'}}))
    await writeFile(join(ext,'driver.js'),"chrome.runtime.onInstalled.addListener(()=>{})")
    const child = spawn(edge,['--load-extension='+ext,'--disable-extensions-except='+ext,'--user-data-dir='+dir,'--remote-debugging-port=0','--disable-backgrounding-occluded-windows','--no-first-run','--no-default-browser-check','--disable-features=CalculateNativeWinOcclusion,Translate,msEdgeTranslate,msEdgeFirstRunExperience','about:blank'],{stdio:'ignore'})
    let launchError
    child.once('error', error => { launchError = error })
    const closed = new Promise(resolve => child.once('close', resolve))
    let browser
    try {
      let port
      for(let n=0;n<150 && !port;n++) {
        if (launchError) throw launchError
        assert.ok(child.exitCode === null && child.signalCode === null, 'Headed browser exited before DevTools was ready')
        try {port=(await readFile(join(dir,'DevToolsActivePort'),'utf8')).split(/\r?\n/)[0]} catch {await pause(100)}
      }
      assert.ok(port,'Edge debugging port')
      browser = await chromium.connectOverCDP('http://127.0.0.1:'+port,{noDefaults:true})

      const ctx = browser.contexts()[0]
      const api = ctx.request
      const headers = {Origin:server.origin}
      const actor = await api.post(server.origin+'/api/session',{headers})
      assert.equal(actor.status(),201)
      const guest = (await actor.json()).guestId
      const page = await ctx.newPage()
      const cdp = await ctx.newCDPSession(page)
      let driver
      for(let i=0;i<80 && !driver;i++){
        for(const sw of ctx.serviceWorkers()){
          if(await sw.evaluate(()=>globalThis.chrome?.runtime?.getManifest()?.name).catch(()=>null)==='SplitParty local focus fixture') driver=sw
        }
        if(!driver) await pause(150)
      }
      assert.ok(driver,'Only the disposable focus-driver extension may control tabs')
      const otherEvent = ctx.waitForEvent('page')
      await driver.evaluate(async ({separate,origin})=>{
        if(separate) await globalThis.chrome.windows.create({url:origin+'/api/health',focused:true,left:600,top:30,width:560,height:650})
        else await globalThis.chrome.tabs.create({url:origin+'/api/health',active:true})
      },{separate,origin:server.origin})
      const other = await otherEvent
      const otherCdp = await ctx.newCDPSession(other)
      const winA = (await cdp.send('Browser.getWindowForTarget')).windowId
      const winB = (await otherCdp.send('Browser.getWindowForTarget')).windowId
      assert.equal(winA !== winB,separate)
      // Only the two acceptance tabs remain in this disposable profile.
      for (const unused of ctx.pages()) if (unused !== page && unused !== other) await unused.close()
      const landingTitle = 'SplitParty focus landing ' + child.pid
      const otherTitle = 'SplitParty focus peer ' + child.pid
      await other.waitForLoadState('domcontentloaded')
      await other.evaluate(title=>{document.title=title},otherTitle)
      const foreground = title => driver.evaluate(async wanted => {
        const tabs=await globalThis.chrome.tabs.query({})
        const tab=tabs.find(t=>t.title===wanted)
        if(!tab) throw Error('Fixture tab title unavailable: '+JSON.stringify(tabs.map(t=>t.title)))
        await globalThis.chrome.tabs.update(tab.id,{active:true})
        await globalThis.chrome.windows.update(tab.windowId,{focused:true})
      },title)
      if (separate) {
        for(const [id,left] of [[winA,0],[winB,590]]) await cdp.send('Browser.setWindowBounds',{windowId:id,bounds:{left,top:30,width:580,height:650}})
      }
      await page.goto(server.origin)
      await page.locator('.creation-limit-counts').waitFor()
      await page.evaluate(title=>{document.title=title},landingTitle)
      await cdp.send('Page.bringToFront')
      await foreground(landingTitle)
      const counts = page.locator('.creation-limit-counts')
      const remaining = separate ? 4 : 5
      await page.waitForFunction(n => document.querySelector('.creation-limit-counts')?.textContent.includes(n+'/5'),remaining)
      await page.waitForFunction(() => document.querySelector('.creation-limit-counts')?.textContent.includes('1/1'))
      await page.evaluate(() => {
        window.focusEvents = []
        for(const type of ['focus','blur','visibilitychange']) (type === 'visibilitychange' ? document : window)
          .addEventListener(type,event => window.focusEvents.push({type:event.type,trusted:event.isTrusted,state:document.visibilityState}))
      })
      await foreground(otherTitle)
      await pause(300)
      const peerActive = await driver.evaluate(async title => (await globalThis.chrome.tabs.query({active:true,lastFocusedWindow:true})).some(tab=>tab.title === title),otherTitle)
      assert.ok(peerActive,'Edge selected the peer tab')
      if (!separate) await page.waitForFunction(()=>document.hidden,undefined,{timeout:3500})
      if(separate) for(const view of [page,other]) await view.waitForFunction(()=>document.visibilityState==='visible',undefined,{timeout:2500})
      const personal = {...headers,'X-Expected-Guest-Id':guest}
      const created = await api.post(server.origin+'/api/rooms',{headers:personal,data:{name:'Focus fixture',displayName:'Focus owner'}})
      assert.equal(created.status(),201)
      const id = (await created.json()).room.id
      assert.ok((await api.post(server.origin+'/api/rooms/'+id+'/delete',{headers:personal})).ok())
      const before = server.requests.length
      await foreground(landingTitle)
      await page.waitForFunction(n => document.querySelector('.creation-limit-counts')?.textContent.includes(n+'/5'),remaining-1,{timeout:10000}).catch(async error=>{
        console.log({separate, events:await page.evaluate(()=>window.focusEvents),state:await page.evaluate(()=>document.visibilityState),counts:await counts.textContent({timeout:1000}).catch(()=>null),reads:server.requests.slice(before).map(r=>r.path)})
        throw error
      })
      const events = await page.evaluate(() => window.focusEvents)
      assert.ok(events.some(e=>e.type==='focus' && e.trusted))
      assert.equal(events.some(e=>e.type==='visibilitychange' && e.state==='hidden'),!separate)
      await counts.getByRole('button').waitFor({timeout:8000})
      const paths = server.requests.slice(before).map(r=>r.path)
      for(const path of ['/api/rooms/availability','/api/rooms/allowance']) assert.ok(paths.includes(path))
      console.log('PASS',separate?'two simultaneously visible windows':'browser-selected peer tab and return',events)
    } finally {
      if (browser) {
        const shutdown = browser.newBrowserCDPSession().then(session => session.send('Browser.close'))
        await Promise.race([shutdown.catch(() => {}), pause(3000, undefined, {ref:false})])
      }
      if (await Promise.race([closed.then(() => false), pause(3000, true, {ref:false})])) {
        child.kill('SIGKILL')
        await Promise.race([closed, pause(3000, undefined, {ref:false}).then(() => {
          throw Error('Browser still running, keeping its disposable profile')
        })])
      }
      assert.equal(dirname(resolve(dir)),resolve(tmpdir()))
      assert.ok(basename(dir).startsWith('splitparty-focus-'))
      await rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:150})
    }
  }
} finally {await server.close()}
