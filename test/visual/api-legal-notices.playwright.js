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
  const guideName = 'Як користуватися'
  const ukrainianSteps = ['Витрати без плутанини', 'Створи кімнату або приєднайся', 'Запроси друзів', 'Додай витрату', 'Перевір підрахунок', 'Взаємні борги']
  const englishSteps = ['Shared expenses, made simple', 'Create or join a room', 'Invite your friends', 'Add an expense', 'Review the settlement', 'How mutual debts are offset']
  const dialog = (tab, name) => tab.getByRole('dialog', { name, exact: true })
  const footerControl = (tab, name, hash) => tab.locator('.footer-utilities')
    .getByRole(hash === 'guide' ? 'link' : 'button', { name, exact: true })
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
    const opener = footerControl(tab, name, hash)
    if (hash === 'guide') {
      check(await opener.getAttribute('href') === '/#guide', 'Guide lost its shareable link')
      await opener.click()
    } else {
      // A button opens the dialog even with a modifier and cannot launch a new tab.
      const tabs = tab.context().pages().length
      await opener.click({ modifiers: ['Control'] })
      check(tab.context().pages().length === tabs, 'A policy button opened another tab')
    }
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
  async function expectStep(notice, label, number, english = false) {
    await notice.getByRole('heading', { name: label, exact: true }).waitFor()
    const progress = english ? `Step ${number} of 6. ${label}` : `Крок ${number} із 6. ${label}`
    check(await notice.locator('.guide-progress').getByRole('status').textContent() === progress, 'Guide must announce the current step and progress')
    check(await notice.locator('.guide-diagram').count() === 1, 'A slide must have one schematic')
    check(await notice.locator('.guide-diagram :is(button, a, input, textarea, select)').count() === 0, 'Schematic must be static')
  }
  async function swipeGuide(tab, notice, horizontal, vertical = 0) {
    const bounds = await notice.getByRole('region').boundingBox()
    check(bounds, 'Guide swipe surface is missing')
    const x = Math.round(bounds.x + bounds.width / 2)
    const y = Math.round(bounds.y + bounds.height * (vertical < 0 ? .78 : .5))
    const cdp = await tab.context().newCDPSession(tab)
    try {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
      for (const progress of [0.25, 0.5, 0.75, 1]) {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove',
          touchPoints: [{ x: x + horizontal * progress, y: y + vertical * progress }] })
      }
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    } finally {
      await cdp.detach()
    }
  }
  async function checkFooter(tab, textZoom = false) {
    const footer = tab.locator('.language-footer')
    check(await footer.locator('.footer-utilities').innerText() === '', 'Footer added a visible caption')
    const icons = footer.locator('.footer-utilities > :is(a, button)')
    const targets = await icons.evaluateAll(elements => elements.map(element => ({
      width: element.getBoundingClientRect().width, height: element.getBoundingClientRect().height,
      x: element.getBoundingClientRect().x, y: element.getBoundingClientRect().y, href: element.getAttribute('href'),
      tag: element.tagName, label: element.getAttribute('aria-label'), title: element.getAttribute('title'),
    })))
    check(targets.map(({ tag, href }) => tag + (href ?? '')).join(',') === `A/#guide,BUTTON,BUTTON${bilingual ? ',BUTTON' : ''}`,
      'Footer must contain the Guide link, Privacy, Terms, and optional language button')
    if (bilingual) check(['Мова', 'Language'].includes(targets.at(-1).label), 'Language must be the fourth footer control')
    check(targets.every(({ width, height, label, title }) => width >= 44 && height >= 44 && label && label === title),
      'Footer icon affordances fail size, accessible name or tooltip')
    check(await footer.evaluate(element => element.scrollWidth <= element.clientWidth), 'Footer overflows')
    if (!textZoom) check(targets.every(({ y }) => y === targets[0].y), 'Normal-width footer icon buttons should be aligned')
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
    const directGuide = await first.newPage()
    const guideRequests = []
    directGuide.on('request', request => {
      if (new globalThis.URL(request.url()).pathname.startsWith('/api/')) guideRequests.push(request.method())
    })
    const direct = dialog(directGuide, guideName)
    await directGuide.goto(origin + '/#guide')
    await expectStep(direct, ukrainianSteps[0], 1)
    await direct.getByRole('button', { name: 'Далі' }).click()
    await expectStep(direct, ukrainianSteps[1], 2)
    await directGuide.reload()
    await expectStep(direct, ukrainianSteps[0], 1)
    await noGuest(first, guideRequests)
    await directGuide.close()

    const landing = await first.newPage()
    await landing.goto(origin)
    await checkFooter(landing)
    check(await landing.locator('dialog[open]').count() === 0, 'Guide opened automatically')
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
    const guideControl = footerControl(landing, guideName, 'guide')
    await guideControl.focus()
    await guideControl.press('Enter')
    const guide = dialog(landing, guideName)
    await expectStep(guide, ukrainianSteps[0], 1)
    check(await guide.getByRole('button', { name: 'Назад' }).isDisabled(), 'Back should be unavailable on step 1')
    await guide.getByRole('button', { name: 'Далі' }).press('Enter')
    await expectStep(guide, ukrainianSteps[1], 2)
    await guide.getByRole('button', { name: 'Назад' }).press('Enter')
    await expectStep(guide, ukrainianSteps[0], 1)
    check(await guide.getByRole('button', { name: 'Далі' }).evaluate(node => node.ownerDocument.activeElement === node), 'Back left focus on disabled button')
    await swipeGuide(landing, guide, -80)
    await expectStep(guide, ukrainianSteps[1], 2)
    await swipeGuide(landing, guide, 80)
    await expectStep(guide, ukrainianSteps[0], 1)
    await swipeGuide(landing, guide, 80)
    await expectStep(guide, ukrainianSteps[0], 1)
    const onGuideHistory = await landing.evaluate(() => globalThis.history.length)
    for (let step = 1; step < ukrainianSteps.length; step++) {
      await guide.getByRole('button', { name: 'Далі' }).click()
      await expectStep(guide, ukrainianSteps[step], step + 1)
      if (ukrainianSteps[step] === 'Перевір підрахунок') {
        const diagram = await guide.locator('.guide-diagram').innerText()
        check(diagram.includes('Переказує') && diagram.includes('Отримує'), 'Transfer roles must be labeled')
      }
    }
    await swipeGuide(landing, guide, -80)
    await expectStep(guide, ukrainianSteps.at(-1), ukrainianSteps.length)
    check((await guide.getByRole('region').textContent()).includes('тобі лишається переказати їй 100 ₴'),
      'Guide must explain the net transfer in the text')
    check(await landing.evaluate(() => globalThis.history.length) === onGuideHistory, 'Guide slides added history entries')
    await guide.getByRole('button', { name: 'Готово' }).click()
    await guide.waitFor({ state: 'detached' })
    check(await guideControl.evaluate(node => node.ownerDocument.activeElement === node), 'Done did not return focus')
    check(landing.url() === origin + '/' && await code.inputValue() === 'K7M4-P9TX', 'Done changed navigation or form state')
    await landing.goForward()
    await expectStep(guide, ukrainianSteps[0], 1)
    await closeToFooter(landing, guideName, guideControl)
    await landing.setViewportSize({ width: 390, height: 720 })
    await checkFooter(landing)
    await landing.locator('.language-footer').screenshot({ path: 'footer-390.png' })
    await openFromFooter(landing, guideName, 'guide')
    await guide.screenshot({ path: 'guide-390.png' })
    await closeToFooter(landing, guideName, guideControl)
    await landing.setViewportSize({ width: 320, height: 380 })
    await landingContent.evaluate((element, position) => { element.scrollTop = position }, scrollPosition)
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

    const homeTab = await first.newPage()
    await homeTab.goto(origin + '/')
    const homeHeading = await homeTab.getByRole('heading', { level: 1 }).elementHandle()
    check(homeHeading, 'Home did not mount')
    await openFromFooter(homeTab, termsName, 'terms')
    await homeTab.goBack()
    await dialog(homeTab, termsName).waitFor({ state: 'detached' })
    await homeTab.goForward()
    await dialog(homeTab, termsName).waitFor()
    await homeTab.goBack()
    await dialog(homeTab, termsName).waitFor({ state: 'detached' })
    await openFromFooter(homeTab, privacyName, 'privacy')
    await homeTab.goBack()
    await dialog(homeTab, privacyName).waitFor({ state: 'detached' })
    await homeTab.goForward()
    await dialog(homeTab, privacyName).waitFor()
    check(await dialog(homeTab, termsName).count() === 0, 'Forward reopened the wrong notice')
    await closeToFooter(homeTab, privacyName, footerControl(homeTab, privacyName, 'privacy'))
    await openFromFooter(homeTab, guideName, 'guide')
    await closeToFooter(homeTab, guideName, footerControl(homeTab, guideName, 'guide'), true)
    check(await homeHeading.evaluate(node => node.isConnected), 'Home was remounted')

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
    for (const [hash, name] of [['guide', guideName], ['terms', termsName], ['privacy', privacyName]]) {
      const control = await openFromFooter(live, name, hash)
      await closeToFooter(live, name, control)
      check(await liveHeading.evaluate(node => node.isConnected), 'Room was remounted')
    }
    check(sessionPosts.length === 0, 'A room notice started an extra guest session')
    await live.getByRole('button', { name: 'Запросити друзів' }).click()
    await dialog(live, 'Запросити друзів').getByRole('img', { name: 'QR-код запрошення' }).waitFor()
    await live.keyboard.press('Escape')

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
      await checkFooter(tab)
      const languageButton = tab.getByRole('button', { name: 'Language', exact: true })
      const options = tab.locator('.language-options')
      const background = control => control.evaluate(node => globalThis.getComputedStyle(node).backgroundColor)
      const idleBackground = await background(languageButton)
      check(idleBackground === await background(footerControl(tab, 'Terms of Use', 'terms')),
        'The language button should share the other footer controls’ idle background')
      await languageButton.hover()
      check(await background(languageButton) !== idleBackground, 'The language button does not show hover feedback')
      await tab.mouse.move(0, 0)
      await languageButton.press('Enter')
      await options.waitFor()
      check(await background(languageButton) !== idleBackground, 'The language button should remain highlighted while open')
      check(await options.getByRole('button', { name: 'English', pressed: true }).count() === 1, 'The menu must show the current language')
      await tab.keyboard.press('Tab')
      check(await options.getByRole('button', { name: 'Українська' }).evaluate(node => node === node.ownerDocument.activeElement),
        'Keyboard focus cannot reach language options')
      await tab.keyboard.press('Escape')
      await options.waitFor({ state: 'hidden' })
      check(await background(languageButton) === idleBackground, 'The language button is still highlighted after closing the menu')
      check(await languageButton.evaluate(node => node === node.ownerDocument.activeElement), 'Language button must regain focus after Escape')
      await openFromFooter(tab, 'How to use', 'guide')
      const englishGuide = dialog(tab, 'How to use')
      for (let step = 0; step < englishSteps.length; step++) {
        await expectStep(englishGuide, englishSteps[step], step + 1, true)
        if (step < englishSteps.length - 1) await englishGuide.getByRole('button', { name: 'Next' }).click()
      }
      await englishGuide.screenshot({ path: 'guide-desktop-en.png' })
      // A native modal keeps the rest of the page inert. Exercise the existing language handler without leaving the slide.
      await tab.getByRole('button', { name: 'Українська', includeHidden: true }).evaluate(button => button.click())
      await expectStep(dialog(tab, guideName), ukrainianSteps.at(-1), ukrainianSteps.length)
      await dialog(tab, guideName).getByRole('button', { name: 'Готово' }).click()
      await dialog(tab, guideName).waitFor({ state: 'detached' })
      const zoomedPhone = await first.newPage()
      await zoomedPhone.goto(origin)
      await zoomedPhone.getByRole('button', { name: 'Мова', exact: true }).tap()
      const mobileOptions = zoomedPhone.locator('.language-options')
      await mobileOptions.waitFor()
      check(await mobileOptions.evaluate(node => {
        const { left, right, top, bottom } = node.getBoundingClientRect()
        return left >= 0 && right <= globalThis.innerWidth && top >= 0 && bottom <= globalThis.innerHeight
      }), 'Language menu overflows the phone viewport')
      await mobileOptions.getByRole('button', { name: 'English' }).tap()
      await mobileOptions.waitFor({ state: 'hidden' })
      check(await zoomedPhone.locator('html').getAttribute('lang') === 'en', 'Touch selection did not change the language')
      await zoomedPhone.getByRole('button', { name: 'Language', exact: true }).tap()
      await mobileOptions.getByRole('button', { name: 'Українська' }).tap()
      await zoomedPhone.evaluate(() => { globalThis.document.documentElement.style.fontSize = '200%' })
      await checkFooter(zoomedPhone, true)
      await openFromFooter(zoomedPhone, guideName, 'guide')
      const zoomed = dialog(zoomedPhone, guideName)
      for (let step = 1; step < ukrainianSteps.length; step++) await zoomed.getByRole('button', { name: 'Далі' }).click()
      const scrollable = zoomed.getByRole('region')
      check(await scrollable.evaluate(element => element.clientHeight > 0 && element.scrollHeight > element.clientHeight &&
        element.scrollWidth <= element.clientWidth), 'Zoomed short guide must scroll without horizontal overflow')
      const height = await scrollable.evaluate(element => element.clientHeight)
      await swipeGuide(zoomedPhone, zoomed, 0, -Math.min(85, height * .6))
      await zoomedPhone.waitForFunction(() => globalThis.document.querySelector('.sheet[open] .room-detail-content')?.scrollTop > 0,
        undefined, { timeout: 3500 })
      await expectStep(zoomed, ukrainianSteps.at(-1), ukrainianSteps.length)
      const done = zoomed.getByRole('button', { name: 'Готово' })
      check(await done.evaluate(button => button.getBoundingClientRect().bottom <= globalThis.innerHeight), 'Zoomed guide navigation is offscreen')
      await done.click()
      await zoomed.waitFor({ state: 'detached' })
      await zoomedPhone.close()
      await tab.getByRole('button', { name: 'Мова', exact: true }).click()
      await options.getByRole('button', { name: 'Українська' }).click()
      await tab.goto(origin + '/#terms')
      await dialog(tab, termsName).waitFor()
      await tab.reload()
      await dialog(tab, termsName).waitFor()
    }
  } finally {
    await Promise.all(contexts.map(context => context.close()))
  }
}
