import process from 'node:process'
import { require, runRealtime } from './runtime.mjs'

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
export async function runBrowser(check, { assets, fixtures, limits } = {}) {
  const { chromium } = require(process.env.SPLITPARTY_PLAYWRIGHT_PACKAGE ?? 'playwright-core')
  let browser, checkErrors
  async function setup(resources, signal) {
    const launching = chromium.launch({
      timeout: 15000,
      channel: process.env.SPLITPARTY_BROWSER_CHANNEL,
      executablePath: process.env.SPLITPARTY_BROWSER_EXECUTABLE,
      headless: process.env.SPLITPARTY_HEADED !== '1',
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
    })
    resources.browser = () => launching.then(client => client.close(), () => {})
    browser = await launching
    signal.throwIfAborted()
    checkErrors = observeBrowser(browser)
  }
  const result = await runRealtime(async (runtime, fixture) => {
    const value = await check(browser, runtime, fixture)
    checkErrors()
    return value
  }, { assets, fixtures, setup, limits })
  checkErrors()
  return result
}
