// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner
async (page) => {
  const origin = new globalThis.URL(page.url()).origin
  const context = await page.context().browser().newContext({
    locale: 'uk-UA', viewport: { width: 390, height: 780 }, isMobile: true, hasTouch: true,
    reducedMotion: 'no-preference',
  })
  const tab = await context.newPage()
  const cdp = await context.newCDPSession(tab)
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const button = (name, includeHidden = false) => tab.getByRole('button', { name, exact: true, includeHidden })
  const dialog = (name) => tab.getByRole('dialog', { name, exact: true })
  const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }],
  })
  async function dismissBySwipe(closingName, target, nextName) {
    const closing = dialog(closingName)
    await closing.waitFor()
    await closing.evaluate(node => Promise.allSettled(node.getAnimations().map(animation => animation.finished)))
    const grip = await closing.locator('.sheet-grip').boundingBox()
    const next = await target?.boundingBox()
    check(grip && (!target || next), 'Could not locate the swipe grip and the next target')
    const x = Math.round(grip.x + grip.width / 2)
    const y = Math.round(grip.y + grip.height / 2)
    const bottom = tab.viewportSize().height - 2

    await touch('touchStart', x, y)
    for (const progress of [.25, .5, .75, 1]) await touch('touchMove', x, Math.round(y + (bottom - y) * progress))
    await touch('touchEnd')
    if (!next) {
      await closing.waitFor({ state: 'detached' })
      return
    }
    const tapX = Math.round(next.x + next.width / 2)
    const tapY = Math.round(next.y + next.height / 2)
    check(tapY > 0 && tapY < bottom, 'The next target is outside the touch viewport')
    // Send the next touch without waiting for the dialog or its animation to disappear.
    await touch('touchStart', tapX, tapY)
    await touch('touchEnd')
    await dialog(nextName).waitFor({ timeout: 2500 })
    check(await tab.locator('dialog[open]').count() === 1, 'Exactly one modal should be open after the first touch')
  }

  try {
    await tab.goto(origin)
    const guide = tab.getByRole('link', { name: 'Як користуватися', exact: true })
    const background = locator => locator.evaluate(node => globalThis.getComputedStyle(node).backgroundColor)
    const guideBackground = await background(guide)
    await guide.tap()
    await dismissBySwipe('Як користуватися')
    check(await background(guide) === guideBackground, 'Swipe dismissal left the guide trigger highlighted')

    await guide.tap()
    await dismissBySwipe('Як користуватися', button('Конфіденційність', true), 'Конфіденційність')
    await dialog('Конфіденційність').getByRole('button', { name: 'Закрити вікно' }).tap()
    await dialog('Конфіденційність').waitFor({ state: 'detached' })
    check(await button('Конфіденційність').evaluate(node => node.ownerDocument.activeElement === node),
      'Closing the next modal should restore focus to its own button')

    await guide.tap()
    // Exercise a tap before the prior notice has finished returning through history.
    await tab.evaluate(() => {
      const history = globalThis.history
      const back = history.back.bind(history)
      history.back = () => {
        history.back = back
        globalThis.setTimeout(back, 100)
      }
    })
    await dismissBySwipe('Як користуватися', button('Умови використання', true), 'Умови використання')
    await dialog('Умови використання').getByRole('button', { name: 'Закрити вікно' }).tap()
    await dialog('Умови використання').waitFor({ state: 'detached' })

    const headers = { Origin: origin }
    const session = await context.request.post(origin + '/api/session', { headers })
    check(session.status() === 201, 'Could not create the local test session')
    const { guestId } = await session.json()
    const created = await context.request.post(origin + '/api/rooms', {
      headers: { ...headers, 'X-Expected-Guest-Id': guestId },
      data: { name: 'Swipe QA', displayName: 'Бонд' },
    })
    check(created.status() === 201, 'Could not create the local test room')
    const { room } = await created.json()
    await tab.goto(origin + '/rooms/' + room.id)
    const peopleOpener = tab.getByRole('button',{name:/^Люди,/})
    const peopleOpenerBackground = await background(peopleOpener)
    await peopleOpener.tap()
    await dismissBySwipe('Люди')
    check(await background(peopleOpener) === peopleOpenerBackground, 'Swipe dismissal left the people trigger highlighted')

    await peopleOpener.tap()
    const people = dialog('Люди')
    await people.waitFor()
    await tab.keyboard.press('Escape')
    check(await people.evaluate(node => node.matches('[open].closing')), 'Exit started with normal motion')
    await tab.emulateMedia({ reducedMotion: 'reduce' })
    check(await tab.evaluate(() => globalThis.matchMedia('(prefers-reduced-motion: reduce)').matches &&
      Boolean(globalThis.document.querySelector('dialog[open].closing'))), 'Motion preference changed before exit finished')
    await people.waitFor({ state: 'detached', timeout: 2500 })
    check(await peopleOpener.evaluate(node => node.matches(':focus')), 'Motion change restores focus')
    await tab.emulateMedia({ reducedMotion: 'no-preference' })

    await peopleOpener.tap()
    await dismissBySwipe('Люди', button('Додати витрату', true), 'Додати витрату')
    await dialog('Додати витрату').getByRole('button', { name: 'Закрити вікно' }).tap()
    await dialog('Додати витрату').waitFor({ state: 'detached' })
    check(tab.url() === origin + '/rooms/' + room.id, 'Opening the next modal changed the room route')
  } finally {
    await cdp.detach()
    await context.close()
  }
}
