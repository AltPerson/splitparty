// Intentionally outside *.playwright.js discovery. The error occurs in a second context.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- check-lifecycle runs this expression.
async page => {
  const peer = await page.context().browser().newPage()
  const observed = peer.waitForEvent('pageerror')
  await peer.evaluate(() => {
    globalThis.setTimeout(() => { throw Error('private browser probe') }, 0)
  })
  await observed
}
