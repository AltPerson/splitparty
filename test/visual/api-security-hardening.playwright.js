// Built preview with disposable D1 seeded by security-legacy-names.sql.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = await Promise.all([0, 1, 2].map(() => browser.newContext({ reducedMotion: 'reduce' })))
  const room = '/rooms/00000000-0000-4000-8000-000000000702'
  const api = '/api' + room
  const legacy = (number) => number === 51 ? '\u202eІра' : 'Profile ' + String(number).padStart(2, '0') + '\u200f'
  const token = String(701).padStart(43, '0')
  const check = (value, reason) => { if (!value) throw Error(reason) }
  const button = (tab, name) => tab.getByRole('button', { name, exact: true })
  const read = async (tab, path, status = 200, method = 'GET', data, headers = {}) => {
    const response = await tab.request.fetch(base + path, { method, data, headers: { Origin: base, 'X-SplitParty-Finance': 'expense-allocation-v4', ...headers } })
    check(response.status() === status, `${method} ${path}: ${response.status()}, expected ${status}`)
    return response
  }
  try {
    const [owner, joiner, outsider] = await Promise.all(contexts.map((context) => context.newPage()))
    const violations = []
    for (const tab of [owner, joiner, outsider]) tab.on('console', (message) => {
      if (/content security policy/i.test(message.text())) violations.push(message.text())
    })
    for (const path of ['/', '/create', '/join', '/recover', '/connect', room, '/unknown-test']) {
      const response = await read(owner, path)
      const headers = response.headers()
      const policy = headers['content-security-policy']
      check(policy?.includes("frame-ancestors 'none'") && policy.includes("script-src 'self'") && !policy.includes('unsafe-'), `CSP on ${path}`)
      check(headers['referrer-policy'] === 'no-referrer' && headers['x-content-type-options'] === 'nosniff', `document headers on ${path}`)
      if (['/join', '/recover', '/connect'].includes(path)) check(headers['cache-control'] === 'no-store', `credential cache on ${path}`)
    }
    const html = await (await read(owner, '/')).text()
    const script = html.match(/src="(\/assets\/[^" ]+\.js)"/)?.[1]
    check(script, 'built script entry')
    const asset = (await read(owner, script)).headers()
    check(asset.etag && !asset['cache-control']?.includes('no-store'), 'hashed assets retain cache validation')
    for (const [path, status, method] of [['/api/health', 200, 'GET'], ['/api/unknown-test', 404, 'GET'], ['/api/health', 405, 'PUT']]) {
      const headers = (await read(owner, path, status, method)).headers()
      check(headers['cache-control'] === 'no-store' && headers['referrer-policy'] === 'no-referrer' &&
        headers['x-content-type-options'] === 'nosniff', `API response headers on ${path}`)
      if (status === 405) check(headers.allow === 'GET', 'preserve the method contract')
    }

    await owner.context().addCookies([{ name: 'splitparty-dev', value: 'L'.repeat(43), url: base }])
    const embedPage = base + '/frame-fixture'
    await outsider.route(embedPage, (route) => route.fulfill({ contentType: 'text/html',
      body: '<iframe title="Frame fixture" src="' + base + room + '"></iframe>',
    }))
    await outsider.goto(embedPage, { waitUntil: 'load' })
    check(await outsider.locator('iframe').count() === 1 && outsider.frames().length === 2 &&
      outsider.frames().every((frame) => frame.url() !== base + room), 'room document cannot be embedded in a page without CSP')
    violations.length = 0

    const original = await (await read(owner, api)).json()
    const { participantId: payerId, membershipVersion, nameRevision, rosterVersion } = original.room
    const profile = original.participants.find((entry) => entry.displayName === legacy(1))
    await read(outsider, '/api/session', 201, 'POST')
    await read(outsider, '/api/rooms', 400, 'POST', { name: original.room.name, displayName: 'Guest' })
    await read(outsider, '/api/rooms', 400, 'POST', { name: 'Room', displayName: legacy(1) })
    await read(owner, api + '/participants', 400, 'POST', { displayName: legacy(1) })
    await read(owner, api + '/rename', 400, 'POST', { name: original.room.name, actorVersion: membershipVersion, nameRevision })
    await read(owner, api + '/rename-profile', 400, 'POST', { participantId: profile.id, displayName: legacy(1), actorVersion: membershipVersion, rosterVersion })
    await read(outsider, '/api/invitations/join', 400, 'POST', { token, displayName: legacy(1) })
    await read(owner, api + '/rename-profile', 200, 'POST', { participantId: profile.id, displayName: 'می‌نا 🧑‍🍳', actorVersion: membershipVersion, rosterVersion })

    const invite = base + '/join#' + token
    await joiner.goto(invite)
    await joiner.getByRole('heading', { name: original.room.name, exact: true }).waitFor()
    await joiner.getByText(legacy(2), { exact: true }).first().waitFor()
    await button(joiner, 'Показати ще вільні профілі').click()
    await joiner.getByText(legacy(51), { exact: true }).first().waitFor()
    await joiner.getByRole('radio', { name: legacy(51) + ' Вільний', exact: true }).check()
    await button(joiner, 'Приєднатися як ' + legacy(51)).click()
    await joiner.waitForURL(base + room)
    const membership = (await (await read(joiner, api)).json()).room
    const legacyId = original.participants.find((entry) => entry.displayName === legacy(51)).id
    check(membership.participantId === legacyId, 'claim preserves the existing participant')

    const latest = (await (await read(owner, api)).json()).room
    const intent = { 'X-Membership-Version': String(latest.membershipVersion), 'X-Roster-Version': String(latest.rosterVersion) }
    const { expense } = await (await read(owner, api + '/expenses', 201, 'POST', {
      description: 'Історична частка', amount: 123, payerId, consumerIds: [legacyId],
    }, intent)).json()
    const { expense: pending } = await (await read(owner, api + '/expenses', 201, 'POST', {
      description: 'Непорахована історична частка', amount: 12345, payerId, consumerIds: [legacyId],
    }, intent)).json()
    const current = (await (await read(joiner, api)).json()).room
    await read(joiner, api + '/membership', 200, 'POST', { action: 'leave', actorVersion: current.membershipVersion, rosterVersion: current.rosterVersion })
    await owner.goto(base + room)
    await button(owner, 'Редагувати витрату: Непорахована історична частка').click()
    const editor = owner.getByRole('dialog', { name: 'Редагувати витрату' })
    await editor.getByRole('textbox', { name: 'Сума' }).fill('543,21')
    await button(editor, 'Зберегти зміни').click()
    const impact = owner.getByRole('dialog', { name: 'Перевір зміни для колишніх учасників' })
    await impact.waitFor()
    for (const [label, digits] of [['Було', '123,45'], ['Буде', '543,21']]) {
      const line = impact.locator('p').filter({ hasText: label + ' ·' })
      const ordered = await line.evaluate((node, { historicalName, digits }) => {
        const doc = node.ownerDocument
        const walker = doc.createTreeWalker(node, globalThis.NodeFilter.SHOW_TEXT)
        const letters = []
        for (let part = walker.nextNode(); part; part = walker.nextNode()) {
          for (let offset = 0; offset < part.length; offset++) {
            const range = doc.createRange()
            range.setStart(part, offset)
            range.setEnd(part, offset + 1)
            letters.push({ text: part.data[offset], x: range.getBoundingClientRect().left })
          }
        }
        const logical = letters.map(({ text }) => text).join('')
        const peerStart = logical.indexOf('Мая')
        const amountStart = logical.indexOf(digits)
        const nameStart = logical.indexOf(historicalName)
        const arrow = logical.indexOf('→')
        const currency = logical.indexOf('₴')
        if ([peerStart, amountStart, nameStart, arrow, currency].some((offset) => offset < 0)) return false
        const nameLetters = letters.slice(nameStart + 1, nameStart + historicalName.length)
        const peerAndAmount = [...letters.slice(peerStart, peerStart + 3),
          ...letters.slice(amountStart, amountStart + digits.length), letters[currency]]
        return nameLetters.every(({ x }) => x < letters[arrow].x) && letters[arrow].x < peerAndAmount[0].x &&
          peerAndAmount.every(({ x }, index) => index === 0 || peerAndAmount[index - 1].x < x)
      }, { historicalName: legacy(51), digits })
      check(ordered, label + ' preserves rendered peer, arrow, digit and currency order')
    }
    await button(impact, 'Скасувати').click()
    await joiner.goto(invite)
    await button(joiner, 'Повернутися як ' + legacy(51)).click()
    await joiner.waitForURL(base + room)
    check((await (await read(joiner, api)).json()).room.participantId === legacyId, 'return preserves identity')
    await read(owner, api + '/rename', 200, 'POST', { name: 'Архів ערב', actorVersion: membershipVersion, nameRevision })
    await joiner.reload()
    await joiner.getByRole('heading', { name: 'Архів ערב', exact: true }).waitFor()
    const {room:afterReturn} = await (await read(owner, api)).json()
    await read(owner, api + '/settlements', 201, 'POST', { confirmed: true, selection: [expense,pending].map(row => ({expenseId: row.id, expectedRevision: row.revision})) }, { 'X-Membership-Version': String(afterReturn.membershipVersion), 'X-Roster-Version': String(afterReturn.rosterVersion) })
    await joiner.reload()
    await button(joiner, 'Вже пораховані · 2').click()
    const history = joiner.getByRole('dialog', { name: 'Вже пораховані' })
    await history.getByText('Історична частка', { exact: true }).waitFor()
    await joiner.keyboard.press('Escape')
    await history.waitFor({ state: 'hidden' })
    await button(joiner, 'Мої розрахунки').click()
    const calculations = joiner.getByRole('dialog', { name: 'Мої розрахунки' })
    await calculations.getByText('Мені переказати', { exact: true }).waitFor()
    await joiner.keyboard.press('Escape')
    check(violations.length === 0, 'normal flow CSP violations: ' + violations.length)
    return { headers: true, cache: true, frameDenial: true, allNameWrites: true, legacyPagination: true, sameIdClaimAndReturn: true,
      legacyFinance: true, renderedTransferOrder: true }
  } finally {
    await Promise.all(contexts.map((context) => context.close()))
  }
}
