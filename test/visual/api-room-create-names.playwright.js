// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Invoked by the visual runner.
async (page) => {
  const origin = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  for (const path of ['/create', '/#walkthrough/start']) {
    const context = await browser.newContext({ locale: 'uk-UA', reducedMotion: 'reduce' })
    const check = (condition, reason) => { if (!condition) throw new Error(path + ' ' + reason) }
    try {
      const tab = await context.newPage()
      let apiRequests = 0
      let writes = 0
      let submittedName
      let errors = 0
      tab.on('pageerror', () => { errors++ })
      tab.on('request', request => {
        if (!request.url().startsWith(origin + '/api/')) return
        apiRequests++
        if (request.method() !== 'POST') return
        writes++
        if (request.url() === origin + '/api/rooms') submittedName = request.postDataJSON().name
      })
      await tab.goto(origin + path)
      const title = tab.getByRole('textbox', { name: 'Назва кімнати', exact: true })
      const organizer = tab.getByRole('textbox', { name: 'Як тебе називати?', exact: true })
      const submit = tab.getByRole('button', { name: 'Створити кімнату', exact: true })
      check(await title.getAttribute('maxlength') === '80' && await organizer.getAttribute('maxlength') === '80',
        'Both inputs limit entry to 80 characters')

      await title.fill('Кімната\u202e')
      await organizer.fill('Іра')
      await submit.click()
      await tab.getByRole('alert').filter({ hasText: 'Введи назву кімнати' }).waitFor()
      await title.fill('  Cafe\u0301\u00a0  room  ')
      await organizer.fill('І\u200fра')
      await submit.click()
      await tab.getByRole('alert').filter({ hasText: 'Введи ім’я' }).waitFor()
      check(writes === 0, 'Invalid names cannot start a session or create a room')

      const displayName = 'А'.repeat(80)
      await organizer.fill(displayName)
      const sessionChanged = await tab.evaluateHandle(() => {
        const result = { changed: false }
        const observer = new globalThis.MutationObserver(() => {
          if (globalThis.document.body.textContent.includes('Сесія змінилася')) result.changed = true
        })
        observer.observe(globalThis.document.body, { childList: true, subtree: true, characterData: true })
        return result
      })
      await submit.click()
      const heading = tab.getByRole('heading', { name: 'Café room', exact: true })
      await heading.waitFor()
      check(!await sessionChanged.evaluate(result => result.changed), 'Creating a room should not announce a guest change')
      if (path === '/create') {
        check(submittedName === 'Café room', 'The live form normalizes the room name before sending it')
        const room = await tab.request.get(origin + '/api' + new globalThis.URL(tab.url()).pathname)
        check(room.status() === 200 && (await room.json()).participants[0].displayName === displayName,
          'The live organizer name survives storage')
      } else {
        check(await heading.textContent() === 'Café room', 'The preview normalizes the room name locally')
        check((await tab.locator('.room-identity').textContent()).includes(displayName), 'The demo keeps the full name')
        check(apiRequests === 0, 'The preview stays local')
      }
      check(errors === 0, 'No uncaught page errors')
    } finally { await context.close() }
  }
}
