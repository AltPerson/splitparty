// Run with the visual runner on a disposable Worker with all local migrations.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = []
  const report = []
  const role = (tab, kind, name) => tab.getByRole(kind, { name, exact: true })
  const button = (tab, name) => role(tab, 'button', name)
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  async function client(width) {
    const context = await browser.newContext({ viewport: { width, height: 900 }, reducedMotion: 'reduce' })
    context.setDefaultTimeout(12_000)
    contexts.push(context)
    const tab = await context.newPage()
    await api(tab, '/api/session', 201, 'POST')
    return tab
  }
  async function api(tab, path, status, method = 'GET', data, headers = {}) {
    const response = await tab.request.fetch(base + path, {
      method, data, headers: { ...await financeHeaders(tab, base, path, method), ...headers },
    })
    check(response.status() === status, method + ' ' + path + ' expected ' + status + ', got ' + response.status())
    return response.json()
  }
  async function checkFormerPages(tab, id) {
    const endpoint = base + '/api/rooms/former'
    const cursor = 'c3bb0848-fa31-4f67-abc4-40aac333c3f7'
    const previous = '56c780fb-7d23-4b7f-8983-cd4f011da698'
    const room = { id, name: 'Попередня', pending: false }
    const requests = []
    const pages = [
      { rooms: [], nextAfter: cursor }, { rooms: [], nextAfter: cursor },
      { rooms: [], nextAfter: cursor }, { rooms: [], nextAfter: previous },
      { rooms: [room], nextAfter: cursor },
      { rooms: [{ ...room, name: 'Оновлена', canReturn: true }], nextAfter: null },
    ]
    const pattern = endpoint + '*'
    await tab.route(pattern, route => {
      requests.push(route.request().url())
      return route.fulfill({ json: pages.shift() ?? { rooms: [], nextAfter: null } })
    })
    try {
      await tab.goto(base + '/')
      const retry = button(tab, 'Спробувати ще раз')
      for (const reason of ['repeated', 'backward']) {
        await retry.waitFor()
        check(requests.splice(0).join() === [endpoint, endpoint + '?after=' + cursor].join(),
          'Stop on a ' + reason + ' cursor until explicit retry')
        await Promise.all([tab.waitForResponse(endpoint + '?after=' + cursor), retry.click()])
      }
      const list = role(tab, 'region', 'Розрахунки з попередніх кімнат')
      await role(list, 'link', 'Повернутися до кімнати: Оновлена').waitFor()
      check(await list.getByRole('listitem').count() === 1, 'Newest row replaces the same room across pages')
    } finally {
      await tab.unroute(pattern)
    }
  }
  async function checkRevokeRecovery(owner, row, roomUrl) {
    const endpoint = roomUrl + '/membership'
    const dialog = role(owner, 'dialog', 'Відкликати дозвіл?')
    const confirm = button(dialog, 'Підтвердити')
    const retry = button(dialog, 'Перевірити стан')
    const writes = []
    const count = request => {
      if (request.url() === endpoint && request.method() === 'POST') writes.push(request.postDataJSON().action)
    }
    owner.on('request', count)
    await owner.emulateMedia({ reducedMotion: 'no-preference' })
    const release = Promise.withResolvers()
    try {
      await button(row, 'Відкликати дозвіл').click()
      await owner.route(endpoint, async route => {
        await release.promise
        const response = await route.fetch()
        check(response.status() === 200, 'Revoke committed before its receipt was lost')
        await route.abort('failed')
      }, { times: 1 })
      await Promise.all([owner.waitForRequest(endpoint), confirm.click()])
      await owner.keyboard.press('Escape')
      await confirm.evaluate(button => button.click())
      check(await confirm.isDisabled() && await dialog.isVisible(), 'Pending revoke blocks dismissal and repeated confirmation')
      release.resolve()
      await retry.waitFor()
      const [read] = await Promise.all([owner.waitForResponse(roomUrl), retry.click()])
      check(read.ok() && read.request().method() === 'GET', 'Check status reads the current roster')
      await dialog.waitFor({ state: 'hidden' })
      await button(row, 'Дозволити повернення').waitFor()
      check(writes.length === 1 && writes[0] === 'revoke', 'A lost revoke receipt must not replay the write')
    } finally {
      release.resolve()
      owner.off('request', count)
      await owner.emulateMedia({ reducedMotion: 'reduce' })
    }
  }
  async function capture(tab, file) {
    check(await tab.locator('html').evaluate((node) => node.scrollWidth <= node.ownerDocument.defaultView.innerWidth),
      'Horizontal overflow in ' + file)
    await tab.screenshot({ path: file + '.png', animations: 'disabled' })
  }
  try {
    for (const width of [320, 1440]) {
      const owner = await client(width)
      const member = await client(width)
      const other = await client(width)
      const roomName = 'Карпатський вечір разом'
      const home = await api(owner, '/api/rooms', 201, 'POST', { name: roomName, displayName: 'Мая' })
      const { id, participantId: payerId } = home.room
      const room = '/rooms/' + id
      const root = '/api' + room
      const token = new globalThis.URL(home.invitationUrl).hash.slice(1)
      const memberInfo = await api(member, '/api/invitations/join', 201, 'POST', { token, displayName: 'Іра Довге Прізвище' })
      const otherInfo = await api(other, '/api/invitations/join', 201, 'POST', { token, displayName: 'Ольга Підгірна' })
      const invitation = base + '/join#' + token
      const visitor = await client(width)
      await visitor.goto(invitation)
      const joinPreview = role(visitor, 'dialog', 'Приєднатися до кімнати')
      await role(joinPreview, 'heading', roomName).waitFor()
      await joinPreview.locator('.join-room-title').getByText('Відкрита', { exact: true }).waitFor()
      await role(joinPreview, 'heading', 'Уже в кімнаті · 3').waitFor()
      check(await joinPreview.getByText('3 людини', { exact: true }).count() === 0, 'Join preview shows the headcount once')
      check(await joinPreview.evaluate((node) => node.ownerDocument.defaultView.getComputedStyle(node, '::backdrop').backdropFilter !== 'none'), 'Join previews blur the homepage')
      await capture(visitor, 'sp049-join-preview-' + width)
      await button(joinPreview, 'Скасувати').click()
      await visitor.waitForURL(base + '/')
      await visitor.getByPlaceholder('Наприклад, K7M4-P9TX').fill(home.joinCode)
      await button(visitor, 'Приєднатися до кімнати').click()
      await joinPreview.getByText(roomName, { exact: true }).waitFor()
      await visitor.keyboard.press('Escape')
      await visitor.waitForURL(base + '/')
      await owner.goto(base + '/')
      await button(owner, 'Видалити кімнату').click()
      await role(owner, 'dialog', 'Видалити кімнату?').getByText(/Ліміт створення оновиться у звичайний час/).waitFor()
      await capture(owner, 'sp049-delete-confirmation-' + width)
      await owner.keyboard.press('Escape')
      await api(owner, root + '/expenses', 201, 'POST',
        { description: 'Спільні продукти для вечері', amount: 100000000, payerId, consumerIds: [memberInfo.participantId, otherInfo.participantId] })

      await owner.goto(base + room)
      await owner.getByRole('button', { name: /^Люди,/ }).click()
      const people = role(owner, 'dialog', 'Люди')
      const row = people.locator('li').filter({ hasText: 'Іра Довге Прізвище' })
      await button(row, 'Видалити учасника').waitFor()
      check(await row.locator('.person').evaluate((node) => {
        const text = node.firstChild
        const range = node.ownerDocument.createRange()
        return Array.from(text.textContent.matchAll(/\S+/g)).every((word) => {
          range.setStart(text, word.index)
          range.setEnd(text, word.index + word[0].length)
          return range.getClientRects().length === 1
        })
      }), 'Names wrap between whole words')
      await capture(owner, 'sp049-people-' + width)
      await button(row, 'Видалити учасника').click()
      await role(owner, 'dialog', 'Видалити учасника?').waitFor()
      await capture(owner, 'sp049-kick-confirmation-' + width)
      await button(role(owner, 'dialog', 'Видалити учасника?'), 'Видалити учасника').click()
      await row.getByText('Видалено з кімнати').waitFor()
      await member.goto(base + room)
      await member.waitForURL(base + '/')
      await role(member, 'heading', 'Розрахунки з попередніх кімнат').waitFor()
      await role(member, 'region', 'Сповіщення').getByText('Кімната недоступна для цієї сесії.').waitFor()
      check(await member.locator('main .field-error').count() === 0, 'Old room denial has no duplicate panel')
      check(await member.getByRole('heading', { name: roomName, exact: true }).count() === 0, 'Old room URL cannot reopen ordinary room')
      await member.goto(invitation)
      await member.waitForURL(base + '/')
      await role(member, 'region', 'Сповіщення').getByText('Кімната недоступна для цієї сесії.').waitFor()
      check(await member.getByRole('dialog').count() === 0, 'Blocked invitation shows only a toast')
      await capture(member, 'sp049-denied-return-' + width)
      await button(row, 'Дозволити повернення').click()
      await role(owner, 'dialog', 'Дозволити повернення?').waitFor()
      await capture(owner, 'sp049-member-grant-' + width)
      await button(role(owner, 'dialog', 'Дозволити повернення?'), 'Підтвердити').click()
      await button(row, 'Відкликати дозвіл').waitFor()
      if (width === 320) {
        await checkFormerPages(member, id)
        await checkRevokeRecovery(owner, row, base + root)
        await button(row, 'Дозволити повернення').click()
        await button(role(owner, 'dialog', 'Дозволити повернення?'), 'Підтвердити').click()
        await button(row, 'Відкликати дозвіл').waitFor()
      }
      await member.goto(invitation)
      const returning = role(member, 'dialog', 'Повернутися до кімнати')
      await button(returning, 'Повернутися як Іра Довге Прізвище').waitFor()
      await capture(member, 'sp049-explicit-return-' + width)
      await button(returning, 'Повернутися як Іра Довге Прізвище').click()
      await member.waitForURL(base + room)
      check((await api(member, root, 200)).room.participantId === memberInfo.participantId, 'Restored same participant ID')

      await member.goto(base + room)
      const personal = base + root + '/calculations'
      const offline = (route) => route.fulfill({ status: 503, json: { error: { code: 'service_unavailable' } } })
      await member.route(personal, offline)
      await button(member, 'Вийти').click()
      const leaving = role(member, 'dialog', 'Вийти з кімнати?')
      await leaving.getByText('Не вдалося перевірити твої розрахунки.').waitFor()
      check(await button(leaving, 'Вийти').isDisabled(), 'Leave is blocked if its finance preview fails')
      await member.unroute(personal, offline)
      await button(leaving, 'Спробувати ще раз').click()
      await leaving.getByText('Є витрати з твоєю участю, які ще не порахували.').waitFor()
      await capture(member, 'sp049-leave-with-balance-' + width)
      let leaveWrites = 0
      member.on('request', (request) => {
        if (request.method() === 'POST' && request.url() === base + root + '/membership') leaveWrites++
      })
      await member.route(personal, offline)
      await button(leaving, 'Вийти').click()
      await member.waitForURL(base + '/#calculations-' + id)
      await button(role(member, 'dialog', 'Мої розрахунки'), 'Оновити розрахунки').waitFor()
      await member.locator('main#main.room-landing').waitFor({ state: 'attached' })
      await member.unroute(personal, offline)
      const retriedFinance = member.waitForResponse(response =>
        response.request().method() === 'GET' && response.url() === personal && response.ok())
      await button(role(member, 'dialog', 'Мої розрахунки'), 'Оновити розрахунки').click()
      check((await (await retriedFinance).json()).pendingInvolvement, 'Read-only retry detects pending expenses for the former member')
      await role(member, 'dialog', 'Мої розрахунки').getByText('Є витрати з твоєю участю, які ще не порахували.').waitFor()
      check(leaveWrites === 1, 'A failed read after committed leave is retried without replaying the leave')
      await owner.goto(base + room)
      await button(owner, 'Редагувати витрату: Спільні продукти для вечері').click()
      const editor = role(owner, 'dialog', 'Редагувати витрату')
      await role(editor, 'textbox', 'Сума').fill('999999,98')
      await button(editor, 'Зберегти зміни').click()
      const impact = role(owner, 'dialog', 'Перевір зміни для колишніх учасників')
      await impact.locator('li > strong').getByText('Іра Довге Прізвище', { exact: true }).waitFor()
      await capture(owner, 'sp049-historical-impact-' + width)
      await button(impact, 'Підтвердити зміни').click()
      await editor.waitFor({ state: 'hidden' })
      await role(owner, 'region', 'Сповіщення').getByText('Витрату збережено.', { exact: true }).waitFor({ state: 'hidden' })
      await owner.getByRole('button', { name: /^Порахувати всі/ }).click()
      const settlement = role(owner, 'dialog', 'Порахувати всі витрати?')
      await settlement.getByText(/У вибраних витратах є люди, які вже вийшли з кімнати/).waitFor()
      await capture(owner, 'sp049-settlement-warning-' + width)
      await button(settlement, 'Підтвердити розрахунок').click()
      await settlement.waitFor({ state: 'hidden' })
      await member.reload()
      const debts = role(member, 'dialog', 'Мої розрахунки')
      await debts.locator('.calculation-pair').getByText('Мая', {exact:true}).waitFor()
      await debts.getByText('Детальна інформація', { exact: true }).click()
      await debts.getByText('Спільні продукти для вечері', { exact: true }).waitFor()
      check(!(await debts.innerText()).includes('Ольга'), 'Personal finance hides unrelated room peer')
      check(!(await debts.innerText()).replace(/\s/g, '').includes('999999,98₴'), 'Personal finance hides original total')
      await capture(member, 'sp049-former-finance-' + width)
      await member.keyboard.press('Escape')
      await member.waitForURL(base + '/')
      await role(member, 'heading', 'Розрахунки з попередніх кімнат').waitFor()
      await capture(member, 'sp049-unfinished-rooms-' + width)

      await owner.goto(base + '/')
      await button(owner, 'Видалити кімнату').click()
      const remove = role(owner, 'dialog', 'Видалити кімнату?')
      await remove.getByText(/Ліміт створення оновиться у звичайний час/).waitFor()
      await button(remove, 'Видалити кімнату').click()
      await remove.getByText('Дані кімнати повністю видалено.').waitFor()
      await button(remove, 'Готово').click()
      await role(owner, 'link', 'Увійти до кімнати: ' + roomName).waitFor({ state: 'hidden' })
      await api(member, root + '/calculations', 404)
      report.push('PASS ' + width + 'px · join overlays, early physical deletion, kick/grant/return, leave, private finance')
    }
    return report
  } finally {
    for (const context of contexts) await context.close()
  }
}
