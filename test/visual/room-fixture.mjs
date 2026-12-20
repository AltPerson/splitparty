// Each scenario owns its contexts. Only an explicit storageState copies an identity.
export function roomFixture(page, financeHeaders) {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = []
  const requestTimeout = 12_000
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const role = (tab, kind, name) => tab.getByRole(kind, { name, exact: true })
  const api = async (tab, path, method = 'GET', data) => tab.request.fetch(base + path, { method, headers: await financeHeaders(tab, base, path, method), data })

  async function newTab({ width = 320, height = 680, storageState } = {}) {
    const context = await browser.newContext({ viewport: { width, height }, storageState, reducedMotion: 'reduce' })
    context.setDefaultTimeout(requestTimeout)
    contexts.push(context)
    return context.newPage()
  }

  // A route held by the scenario is outside Playwright's action timeout.
  async function waitForRequestStage(promise, stage) {
    let timer
    try {
      const failure = new Error(stage)
      const timeout = new Promise((_, reject) => {
        timer = globalThis.setTimeout(() => reject(failure), requestTimeout)
      })
      return await Promise.race([promise, timeout])
    } finally {
      globalThis.clearTimeout(timer)
    }
  }

  const createSession = async (tab) => {
    const result = await api(tab, '/api/session', 'POST')
    check(result.status() === 201, 'Seeded the independent test session')
    return (await result.json()).guestId
  }

  const openRoomDialog = async (tab, label) => {
    const opener = label === 'Люди' ? tab.getByRole('button', { name: /^Люди,/ }) : role(tab, 'button', label)
    await opener.press('Enter')
    const dialog = role(tab, 'dialog', label === 'Видалити кімнату' ? 'Видалити кімнату?' : label)
    await dialog.waitFor()
    return dialog
  }

  const hold = async (tab, path, { loseResponse = false, method } = {}) => {
    const received = Promise.withResolvers()
    const release = Promise.withResolvers()
    const statuses = []
    await tab.route(base + path, async (route) => {
      if (method && route.request().method() !== method) return route.continue()
      const result = await route.fetch()
      statuses.push(result.status())
      received.resolve(result.status())
      await release.promise
      if (loseResponse) await route.abort()
      else await route.fulfill({ response: result })
    })
    return { received: received.promise, release: release.resolve, statuses }
  }

  const checkLockedSheet = async (tab, dialog) => {
    const close = role(dialog, 'button', 'Закрити вікно')
    await dialog.locator('button[aria-busy="true"]:disabled').waitFor()
    await tab.keyboard.press('Escape')
    check(await dialog.isVisible(), 'Escape cannot dismiss an in-flight write')
    check(await close.isDisabled(), 'Close button is disabled during a pending write')
    const box = await close.boundingBox()
    await tab.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    check(await dialog.isVisible(), 'Clicking Close cannot dismiss an in-flight write')
    await tab.mouse.click(tab.viewportSize().width / 2, 2)
    check(await dialog.isVisible(), 'The backdrop cannot dismiss an in-flight write')
  }

  return {
    base, check, role, api, newTab, createSession, waitForRequestStage, openRoomDialog, hold, checkLockedSheet,
    contextCount: () => contexts.length,
    close: () => Promise.all(contexts.map(context => context.close())),
  }
}
