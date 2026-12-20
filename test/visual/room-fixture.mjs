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

  async function expenseRoom(tab, { group = false, history = false, single = false } = {}) {
    await createSession(tab)
    const created = await api(tab, '/api/rooms', 'POST', { name: 'Подорож', displayName: 'Богдан' })
    check(created.ok(), 'Create expense fixture')
    const { room } = await created.json()
    const path = '/api/rooms/' + room.id
    const names = ['Мая', 'Оля', 'Данило', 'Софія']
    if (group) names.push('Марко', 'Іра', 'Леся', 'Тарас', 'Назар')
    const people = [room.participantId]
    for (const displayName of names) {
      const profile = await api(tab, path + '/participants', 'POST', { displayName })
      check(profile.ok(), 'Add expense participant')
      people.push((await profile.json()).id)
    }
    const [me, maya, olga, dan] = people
    const four = people.slice(0, 4)
    const selection = []
    async function buy(description, amount, payerId, consumerIds) {
      const result = await api(tab, path + '/expenses', 'POST', { description, amount, payerId, consumerIds })
      check(result.ok(), 'Save expense')
      const { expense } = await result.json()
      selection.push({ expenseId: expense.id, expectedRevision: expense.revision })
    }
    if (history) {
      await buy('Будинок на вихідні', 300000, olga, four)
      await buy('Кава в дорогу', 18000, me, [maya, dan])
      const { room: latest } = await (await api(tab, path)).json()
      const result = await tab.request.post(base + path + '/settlements', {
        headers: { ...await financeHeaders(tab, base, path + '/settlements', 'POST'),
          'X-Membership-Version': String(latest.membershipVersion), 'X-Roster-Version': String(latest.rosterVersion) },
        data: { confirmed: true, selection },
      })
      check(result.ok(), 'Finalize expense fixture')
    } else if (group) {
      await buy('Продукти для компанії', 250000, maya, people)
    } else {
      await buy('Продукти з ринку', 85000, maya, four)
      if (!single) {
        await buy('Обід у колибі', 72000, me, four)
        await buy('Квитки на потяг', 42000, dan, [me, dan])
      }
    }
    return base + '/rooms/' + room.id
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

  async function activateDuringExit(tab, dialog, control) {
    await control.focus()
    await control.evaluate(node => {
      globalThis.enterDuringExit = false
      node.addEventListener('keydown', event => {
        if (event.key !== 'Enter') return
        const sheet = node.closest('dialog')
        globalThis.enterDuringExit = sheet.matches('[open].closing') &&
          sheet.getAnimations().some(animation => animation.playState === 'running')
      })
    })
    await tab.keyboard.press('Escape')
    await tab.keyboard.press('Enter')
    await dialog.waitFor({ state: 'detached' })
    check(await tab.evaluate(() => globalThis.enterDuringExit), 'Enter reached the focused control during animated exit')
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
    base, check, role, api, newTab, createSession, expenseRoom, waitForRequestStage, openRoomDialog, hold, checkLockedSheet, activateDuringExit,
    contextCount: () => contexts.length,
    close: () => Promise.all(contexts.map(context => context.close())),
  }
}
