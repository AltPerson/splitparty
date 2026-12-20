import { once } from 'node:events'
import process from 'node:process'
import { require, startRuntime, closeResources } from './runtime.mjs'

// Context errors include every tab and popup. Never print exception text, URLs or guest data.
export function observeBrowser(browser) {
  let errors = 0
  const observe = context => context.on('weberror', () => { errors++ })
  browser.on('context', observe)
  for (const context of browser.contexts()) observe(context)
  return () => {
    if (errors) throw new Error(`Unexpected browser errors: ${errors}`)
  }
}

// Reuse Chromium, but never the Worker or D1, between independent fixtures.
export async function runBrowser(check, { assets, fixtures = [undefined] } = {}) {
  const { chromium } = require(process.env.SPLITPARTY_PLAYWRIGHT_PACKAGE ?? 'playwright-core')
  const stop = new globalThis.AbortController()
  const interrupt = () => stop.abort(new Error('Realtime scenario interrupted'))
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  for (const name of signals) process.on(name, interrupt)
  const interrupted = once(stop.signal, 'abort')
  let browser, runtime, checkErrors, result, failure
  try {
    browser = await chromium.launch({
      channel: process.env.SPLITPARTY_BROWSER_CHANNEL,
      executablePath: process.env.SPLITPARTY_BROWSER_EXECUTABLE,
      headless: process.env.SPLITPARTY_HEADED !== '1',
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
    })
    checkErrors = observeBrowser(browser)
    for (const [index, fixture] of fixtures.entries()) {
      runtime = await startRuntime(assets, stop.signal)
      stop.signal.throwIfAborted()
      result = await Promise.race([
        check(browser, runtime, fixture),
        interrupted.then(() => stop.signal.throwIfAborted()),
      ])
      checkErrors()
      if (index < fixtures.length - 1) {
        const previous = runtime
        runtime = undefined
        await previous.close()
      }
    }
  } catch (error) {
    failure = error
  }
  try {
    await closeResources({
      browser: () => browser?.close(),
      runtime: () => runtime?.close(),
    }, failure)
  } finally {
    for (const name of signals) process.off(name, interrupt)
  }
  stop.signal.throwIfAborted()
  checkErrors()
  return result
}
