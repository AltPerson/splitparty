// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner
async (page) => {
  const origin = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = []
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const bilingual = globalThis.process.env.VITE_LANGUAGE_PREVIEW === '1'
  const mobile = { viewport: { width: 320, height: 380 }, isMobile: true, hasTouch: true }
  const termsName = 'Умови використання'
  const privacyName = 'Конфіденційність'
  const dialog = (tab, name) => tab.getByRole('dialog', { name, exact: true })
  const link = (tab, name) => tab.getByRole('link', { name, exact: true })
  const noGuest = async (context, requests) => {
    check(requests.length === 0, 'A direct notice made an app API request')
    check((await context.cookies()).length === 0, 'A direct notice created a session cookie')
  }
  async function fresh(locale, narrow = true) {
    const context = await browser.newContext({ locale, reducedMotion: 'reduce', ...(narrow ? mobile : {}) })
    contexts.push(context)
    return context
  }
  async function openFromFooter(tab, name, hash) {
    const url = tab.url()
    const opener = link(tab, name)
    check(await opener.getAttribute('href') === '/#' + hash, 'Footer control lost its shareable link')
    await opener.click()
    await dialog(tab, name).waitFor()
    check(tab.url() === url, 'Opening a notice changed the underlying URL')
    check(await tab.locator('dialog[open]').count() === 1, 'More than one legal notice is open')
    return opener
  }
  async function closeToFooter(tab, name, opener, viaButton = false) {
    if (viaButton) await dialog(tab, name).getByRole('button', { name: 'Закрити вікно' }).click()
    else await tab.keyboard.press('Escape')
    await dialog(tab, name).waitFor({ state: 'detached' })
    check(await opener.evaluate(element => element.ownerDocument.activeElement === element), 'Footer focus was not restored')
  }
  try {
    const first = await fresh('uk-UA')
    for (const [hash, name] of [['terms', termsName], ['privacy', privacyName]]) {
      const tab = await first.newPage()
      const requests = []
      tab.on('request', request => { if (new globalThis.URL(request.url()).pathname.startsWith('/api/')) requests.push(request.method()) })
      await tab.goto(origin + '/#' + hash)
      const notice = dialog(tab, name)
      await notice.waitFor({ timeout: 7000 })
      await noGuest(first, requests)
      await tab.reload()
      await notice.waitFor()
      check(await notice.getByRole('region').evaluate(element => {
        element.scrollTop = element.scrollHeight
        return element.scrollTop > 0 && element.scrollWidth <= element.clientWidth
      }), 'Notice should scroll on a short screen without horizontal overflow')
      for (let index = 0; index < 4; index++) {
        await tab.keyboard.press('Tab')
        check(await notice.evaluate(node => node.contains(node.ownerDocument.activeElement) ||
          node.ownerDocument.activeElement === node.ownerDocument.body), 'Tab focused a background control')
      }
      await noGuest(first, requests)
      await tab.close()
    }
    const landing = await first.newPage()
    await landing.goto(origin)
    const code = landing.getByRole('textbox', { name: 'Є код кімнати?' })
    await code.fill('K7M4-P9TX')
    const landingContent = landing.locator('.room-landing')
    const scrollPosition = await landingContent.evaluate(element => {
      element.scrollTop = element.scrollHeight
      return element.scrollTop
    })
    check(scrollPosition > 0, 'The short landing screen did not scroll')
    const posts = []
    landing.on('request', request => {
      if (request.method() === 'POST' && new globalThis.URL(request.url()).pathname === '/api/session') posts.push('session')
    })
    const opener = await openFromFooter(landing, termsName, 'terms')
    const terms = dialog(landing, termsName)
    for (const text of ['безкоштовний некомерційний', 'не створює юридичного боргу', 'Перед переказом', 'не фіксує',
      '«як є»', 'дозволених застосовним законодавством']) {
      check((await terms.textContent()).includes(text), 'Missing Ukrainian Terms content')
    }
    await closeToFooter(landing, termsName, opener)
    check(await code.inputValue() === 'K7M4-P9TX', 'Closing Terms discarded a landing draft')
    const privacy = await openFromFooter(landing, privacyName, 'privacy')
    await closeToFooter(landing, privacyName, privacy, true)
    check(await code.inputValue() === 'K7M4-P9TX' && posts.length === 0, 'Notices disturbed landing data or guest session')
    check(await landingContent.evaluate(element => element.scrollTop) === scrollPosition, 'Notices reset the landing scroll position')
    check(await landing.locator('html').evaluate(element => element.scrollWidth <= globalThis.innerWidth), 'Footer overflows at 320px')

    const demo = await first.newPage()
    await demo.goto(origin + '/#expenses')
    const demoHeading = await demo.getByRole('heading', { level: 1 }).elementHandle()
    check(demoHeading, 'Demo did not mount')
    await openFromFooter(demo, termsName, 'terms')
    await demo.goBack()
    await dialog(demo, termsName).waitFor({ state: 'detached' })
    await demo.goForward()
    await dialog(demo, termsName).waitFor()
    await demo.goBack()
    await dialog(demo, termsName).waitFor({ state: 'detached' })
    await openFromFooter(demo, privacyName, 'privacy')
    await demo.goBack()
    await dialog(demo, privacyName).waitFor({ state: 'detached' })
    await demo.goForward()
    await dialog(demo, privacyName).waitFor()
    check(await dialog(demo, termsName).count() === 0, 'Forward reopened the wrong notice')
    await closeToFooter(demo, privacyName, link(demo, privacyName))
    check(await demoHeading.evaluate(node => node.isConnected), 'Demo was remounted')

    const owner = await fresh('uk-UA')
    const headers = { Origin: origin }
    const session = await owner.request.post(origin + '/api/session', { headers })
    check(session.status() === 201, 'Could not create a disposable guest')
    const { guestId } = await session.json()
    const created = await owner.request.post(origin + '/api/rooms', { headers: { ...headers, 'X-Expected-Guest-Id': guestId },
      data: { name: 'Legal notices QA', displayName: 'Бонд' } })
    check(created.status() === 201, 'Could not create a disposable room')
    const { room } = await created.json()
    const live = await owner.newPage()
    const sessionPosts = []
    live.on('request', request => {
      if (request.method() === 'POST' && new globalThis.URL(request.url()).pathname === '/api/session') sessionPosts.push('session')
    })
    await live.goto(origin + '/rooms/' + room.id)
    const liveHeading = await live.getByRole('heading', { name: 'Legal notices QA', exact: true }).elementHandle()
    check(liveHeading, 'Room did not mount')
    for (const [hash, name] of [['terms', termsName], ['privacy', privacyName]]) {
      const control = await openFromFooter(live, name, hash)
      await closeToFooter(live, name, control)
      check(await liveHeading.evaluate(node => node.isConnected), 'Room was remounted')
    }
    check(sessionPosts.length === 0, 'A room notice started an extra guest session')

    if (bilingual) {
      const english = await fresh('en-GB', false)
      const tab = await english.newPage()
      const requests = []
      tab.on('request', request => { if (new globalThis.URL(request.url()).pathname.startsWith('/api/')) requests.push(request.method()) })
      await tab.goto(origin + '/#terms')
      const notice = dialog(tab, 'Terms of Use')
      await notice.waitFor()
      for (const text of ['free, noncommercial', 'do not by themselves create a legal debt', 'Before sending money',
        'record or monitor actual payments', '“as is”', 'extent permitted by applicable law']) {
        check((await notice.textContent()).includes(text), 'Missing English Terms content')
      }
      await noGuest(english, requests)
      await tab.keyboard.press('Escape')
      await tab.waitForURL(origin + '/')
      await tab.getByRole('button', { name: 'Українська' }).click()
      await tab.goto(origin + '/#terms')
      await dialog(tab, termsName).waitFor()
      await tab.reload()
      await dialog(tab, termsName).waitFor()
    }
  } finally {
    await Promise.all(contexts.map(context => context.close()))
  }
}
