// Run against a disposable local Worker with all D1 migrations.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = []
  const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true })
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  async function client(width) {
    const context = await browser.newContext({ viewport: { width, height: 850 }, reducedMotion: 'reduce' })
    context.setDefaultTimeout(12_000)
    contexts.push(context)
    const tab = await context.newPage()
    await post(tab, '/api/session', undefined, 201)
    return tab
  }
  async function post(tab, path, data, status = 200) {
    const response = await tab.request.post(base + path, {
      data, headers: await financeHeaders(tab, base, path, 'POST'),
    })
    check(response.status() === status, path + ' returned ' + response.status())
    return response.json()
  }
  async function capture(tab, key, width) {
    check(await tab.locator('html').evaluate((node) => node.scrollWidth <= node.clientWidth), 'No horizontal overflow in ' + key)
    await tab.screenshot({ path: key + '-' + width + '.png', animations: 'disabled' })
  }
  async function holdLeaveReceipt(tab, path, drop = false) {
    let release
    const held = new Promise(resolve => { release = resolve })
    await tab.route(base + path + '/membership', async intercepted => {
      const response = await intercepted.fetch()
      check(response.status() === 200, 'The server committed the voluntary leave')
      await held
      if (drop) await intercepted.abort('failed')
      else await intercepted.fulfill({ response })
    }, { times: 1 })
    return release
  }
  try {
    for (const width of [320, 1440]) {
      const [owner, member] = await Promise.all([client(width), client(width)])
      const { room, joinCode } = await post(owner, '/api/rooms', { name: 'Карпати', displayName: 'Мая' }, 201)
      const path = '/api/rooms/' + room.id
      const url = base + '/rooms/' + room.id
      const { participantId } = await post(member, '/api/invitations/join', { code: joinCode, displayName: 'Оля' }, 201)
      await post(owner, path + '/participants', { displayName: 'Степан' }, 201)
      const { id: referenced } = await post(owner, path + '/participants', { displayName: 'Ірина' }, 201)
      await post(owner, path + '/expenses', { description: 'Спільна покупка', amount: 50, payerId: room.participantId, consumerIds: [referenced] }, 201)
      await member.goto(url)
      await member.emulateMedia({ reducedMotion: 'no-preference' })
      let renamePosts = 0
      member.on('request', request => {
        if (request.method() === 'POST' && request.url() === base + path + '/rename') renamePosts++
      })
      await role(member, 'button', 'Карпати').click()
      const title = role(member, 'textbox', 'Назва кімнати')
      await title.fill('   ')
      await title.press('Enter')
      await title.and(member.locator('[aria-invalid="true"]')).waitFor()
      await title.fill('  Карпати  ')
      await title.press('Tab')
      await role(member, 'button', 'Карпати').click()
      check(renamePosts === 0, 'Invalid input and a normalized no-op on blur do not write')
      await title.fill('Карпатський вечір')
      check(await title.evaluate((node) => {
        const style = node.ownerDocument.defaultView.getComputedStyle(node)
        return style.borderTopWidth === '0px' && style.backgroundColor === 'rgba(0, 0, 0, 0)'
      }), 'Room title is edited in place without a border or fill')
      await capture(member, 'rename-room', width)
      await title.press('Enter')
      await role(member, 'heading', 'Карпатський вечір').waitFor()
      await role(member, 'button', 'Карпатський вечір').click()
      await title.fill('Скасована назва')
      await title.press('Escape')
      await member.keyboard.press('Enter')
      await title.waitFor()
      check(await title.inputValue() === 'Карпатський вечір' && renamePosts === 1,
        'Escape then Enter reopens the saved title without writing the cancelled draft')

      const renameAsOwner = async (name) => {
        const { room } = await (await owner.request.get(base + path)).json()
        await post(owner, path + '/rename', { name, actorVersion: room.membershipVersion, nameRevision: room.nameRevision })
      }
      await title.fill('Застаріла чернетка')
      await renameAsOwner('Нова назва організатора')
      await title.press('Enter')
      await member.getByRole('alert').filter({ hasText: 'Назву вже змінено' }).waitFor()
      check(await title.inputValue() === 'Нова назва організатора', 'A conflict displays the current name for review')

      let received
      let release
      const committedRename = new Promise((resolve) => { received = resolve })
      const held = new Promise((resolve) => { release = resolve })
      await member.route(base + path + '/rename', async (route) => {
        const response = await route.fetch()
        received(response.status())
        await held
        await route.fulfill({ response })
      }, { times: 1 })
      try {
        await title.fill('Назва з відкладеною відповіддю')
        await title.press('Enter')
        check(await committedRename === 200, 'The edited name was written before holding its receipt')
        await title.press('Escape')
        await title.press('Enter')
        await title.press('Tab')
        check(await title.isVisible() && !await title.isEditable(), 'Escape cannot cancel a submitted rename')
        await renameAsOwner('Найновіша назва')
      } finally { release() }
      await role(member, 'button', 'Найновіша назва').waitFor()
      check(renamePosts === 3, 'Save, conflict and reconfirm each write once despite Enter and blur during a held response')
      await member.emulateMedia({ reducedMotion: 'reduce' })
      check(await role(member, 'button', 'Назва з відкладеною відповіддю').count() === 0, 'A late receipt cannot restore a superseded name')

      await member.getByRole('button', { name: /^Люди,/ }).click()
      const people = role(member, 'dialog', 'Люди')
      const freeRow = people.locator('li').filter({ hasText: 'Степан' })
      const protectedRow = people.locator('li').filter({ hasText: 'Ірина' })
      await role(freeRow, 'button', 'Видалити вільний профіль').waitFor()
      check(await role(protectedRow, 'button', 'Видалити вільний профіль').count() === 0, 'Historic expense reference suppresses delete')
      await capture(member, 'free-profile-actions', width)
      await role(freeRow, 'button', 'Перейменувати вільний профіль').click()
      const rename = role(member, 'dialog', 'Перейменувати вільний профіль')
      await role(rename, 'textbox', 'Ім’я або нікнейм').fill('Степанко')
      await capture(member, 'rename-profile', width)
      await role(rename, 'button', 'Зберегти').click()
      await rename.waitFor({ state: 'hidden' })
      const renamed = people.locator('li').filter({ hasText: 'Степанко' })
      await role(renamed, 'button', 'Видалити вільний профіль').click()
      const remove = role(member, 'dialog', 'Видалити вільний профіль?')
      await remove.waitFor()
      await capture(member, 'remove-profile', width)
      await role(remove, 'button', 'Видалити вільний профіль').click()
      await renamed.waitFor({ state: 'detached' })
      await member.keyboard.press('Escape')
      await people.waitFor({ state: 'hidden' })

      await role(member, 'button', 'Вийти').click()
      const leave = role(member, 'dialog', 'Вийти з кімнати?')
      await leave.waitFor()
      await leave.getByText('Перевіряємо твої розрахунки…').waitFor({ state: 'hidden' })
      check(await role(leave, 'button', 'Вийти').isEnabled(), 'Leave preview finished before the expense was added')
      await post(owner, path + '/expenses', {
        description: 'Витрата додана перед виходом', amount: 100, payerId: room.participantId, consumerIds: [participantId],
      }, 201)
      const releaseLeave = width === 320 ? await holdLeaveReceipt(member, path) : undefined
      try {
        await role(leave, 'button', 'Вийти').click()
        if (releaseLeave) {
          await member.getByRole('status').filter({ hasText: 'Виходимо з кімнати…' }).waitFor()
          check(await member.getByRole('heading', { name: 'Найновіша назва' }).count() === 0, 'Revoked room data has cleared')
        }
      } finally { releaseLeave?.() }
      await member.waitForURL(base + '/#calculations-' + room.id)
      await role(member, 'dialog', 'Мої розрахунки').getByText('Є витрати з твоєю участю, які ще не порахували.').waitFor()
    }
    for (const interrupt of ['back', 'identity', 'lost-receipt']) {
      const [owner, member] = await Promise.all([client(390), client(390)])
      const { room, joinCode } = await post(owner, '/api/rooms', { name: 'Відкладений вихід', displayName: 'Власник' }, 201)
      const path = '/api/rooms/' + room.id
      const { participantId } = await post(member, '/api/invitations/join', { code: joinCode, displayName: 'Учасник' }, 201)
      await post(owner, path + '/expenses', { description: 'Поїздка', amount: 120, payerId: room.participantId, consumerIds: [participantId] }, 201)
      await member.goto(base + '/#my-rooms')
      await role(member, 'link', 'Увійти до кімнати: Відкладений вихід').click()
      await role(member, 'button', 'Вийти').click()
      const dialog = role(member, 'dialog', 'Вийти з кімнати?')
      await dialog.getByText('Є витрати з твоєю участю, які ще не порахували.').waitFor()
      const lost = interrupt === 'lost-receipt'
      let writes = 0
      const writeUrl = base + path + '/membership'
      member.on('request', req => { if (req.url() === writeUrl && req.method() === 'POST') writes++ })
      const release = await holdLeaveReceipt(member, path, lost)
      const receipt = lost ? member.waitForEvent('requestfailed', req => req.url() === writeUrl) :
        member.waitForResponse(res => res.url() === writeUrl && res.request().method() === 'POST')
      const destination = base + (interrupt === 'back' ? '/#my-rooms' : lost ? '/#calculations-' + room.id : '/')
      try {
        await role(dialog, 'button', 'Вийти').click()
        await member.getByRole('status').filter({ hasText: 'Виходимо з кімнати…' }).waitFor()
        if (interrupt === 'back') await member.goBack()
        if (interrupt === 'identity') {
          await member.context().clearCookies()
          await member.evaluate(() => globalThis.dispatchEvent(new globalThis.Event('focus')))
        }
        if (!lost) await member.waitForURL(destination)
      } finally { release() }
      await receipt
      await member.waitForURL(destination)
      if (lost) await role(member, 'dialog', 'Мої розрахунки').getByText('Є витрати з твоєю участю, які ще не порахували.').waitFor()
      await member.waitForLoadState('networkidle')
      check(writes === 1, 'Confirmed leave is never automatically repeated')
      check(member.url() === destination && (await role(member, 'dialog', 'Мої розрахунки').count()) === Number(lost),
        'Late financial navigation respects ' + interrupt)
    }
    return 'PASS · room and free-profile editing, historical reference protection and post-leave refresh at 320 and 1440 px'
  } finally {
    await Promise.all(contexts.map((context) => context.close()))
  }
}
