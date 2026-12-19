// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = await Promise.all([1440, 390, 320].map((width) => browser.newContext({ viewport: { width, height: 850 } })))
  const [owner, tokenGuest, codeGuest] = await Promise.all(contexts.map((context) => context.newPage()))
  const check = (condition, message) => { if (!condition) throw new Error(message) }
  const role = (tab, kind, name) => tab.getByRole(kind, { name, exact: true })
  async function post(tab, path, data, status) {
    const response = await tab.request.post(base + path, { headers: { Origin: base }, data })
    check(response.status() === status, 'Unexpected status for ' + path)
    return response.json()
  }
  try {
    await post(owner, '/api/session', undefined, 201)
    const { room, invitationUrl, joinCode } = await post(owner, '/api/rooms', { name: 'Похід із друзями', displayName: 'Максим' }, 201)
    const root = '/api/rooms/' + room.id
    let previewRequests = 0
    let joinRequests = 0
    tokenGuest.on('request', (request) => {
      const path = new globalThis.URL(request.url()).pathname
      if (request.method() === 'POST' && path === '/api/invitations/preview') previewRequests++
      if (request.method() === 'POST' && path === '/api/invitations/join') joinRequests++
    })
    await tokenGuest.goto(base + '/join#invalid')
    await tokenGuest.getByRole('alert').filter({ hasText: 'Відкрий повне запрошення' }).waitFor()
    await tokenGuest.waitForURL(base + '/')
    check(previewRequests === 0, 'Malformed links do not request a preview')
    const previewPath = base + '/api/invitations/preview'
    await tokenGuest.route(previewPath, (route) => route.fulfill({ status: 503, json: { error: { code: 'service_unavailable' } } }))
    await tokenGuest.goto(invitationUrl)
    const retry = role(tokenGuest, 'button', 'Спробувати ще раз')
    await retry.waitFor()
    check(previewRequests === 1 && joinRequests === 0, 'The link automatically requests one preview')
    await tokenGuest.unroute(previewPath)
    await retry.click()
    for (const count of [0, 1, 2]) {
      if (count) {
        await post(owner, root + '/participants', { displayName: 'Профіль ' + count }, 201)
        await tokenGuest.reload()
      }
      await role(tokenGuest, 'heading', room.name).waitFor()
      const people = role(tokenGuest, 'region', `Уже в кімнаті · ${count + 1}`)
      await people.waitFor()
      check(await people.getByText('(вільний профіль)', { exact: true }).count() === count, 'The roster includes and labels every prepared profile')
      check(previewRequests === count + 2 && joinRequests === 0, 'Each fresh preview makes one request and does not join')
      const free = tokenGuest.getByRole('radio', { name: /Вільний$/ })
      check(await free.count() === count, 'The preview shows every free profile in the small roster')
      if (count) {
        check(await role(tokenGuest, 'button', 'Продовжити').isDisabled(), 'Preview never preselects a free profile')
        // Profiles created in the same second are ordered by id, independently of their names.
        await role(tokenGuest, 'radio', 'Профіль 1 Вільний').check()
        check(await role(tokenGuest, 'button', 'Приєднатися як Профіль 1').isEnabled(), 'The chosen profile is named before joining')
      } else {
        check(await role(tokenGuest, 'textbox', 'Як тебе називати?').isVisible(), 'An empty roster of free profiles opens the name form')
      }
      for (const width of [390, 1440]) {
        await tokenGuest.setViewportSize({ width, height: 850 })
        check(await tokenGuest.locator('html').evaluate((node) => node.scrollWidth <= node.clientWidth), 'Preview fits at ' + width)
        await tokenGuest.locator('html').evaluate(async (node) => { await node.ownerDocument.fonts.ready })
        await tokenGuest.screenshot({ path: `join-preview-free-${count}-${width}.png`, fullPage: true, animations: 'disabled' })
      }
    }
    await role(tokenGuest, 'button', 'Скасувати').press('Enter')
    await tokenGuest.waitForURL((url) => url.pathname === '/' && !url.hash)
    check(joinRequests === 0, 'Cancelling the preview does not join the room')
    await owner.goto(invitationUrl)
    await owner.waitForURL((url) => url.pathname === '/rooms/' + room.id && !url.hash)
    const confirm = name => role(tokenGuest, 'button', 'Приєднатися як ' + name)
    const newProfile = role(tokenGuest, 'radio', 'Створити свій профіль')
    const name = role(tokenGuest, 'textbox', 'Як тебе називати?')
    const rosterChanged = tokenGuest.getByRole('alert').filter({ hasText: 'Список людей змінився' })
    const changeFree = async (oldName, displayName) => {
      const { room: current, participants } = await (await owner.request.get(base + root)).json()
      const { id } = participants.find(profile => profile.displayName === oldName)
      await post(owner, root + (displayName ? '/rename-profile' : '/remove-profile'), {
        participantId: id, ...(displayName && { displayName }),
        actorVersion: current.membershipVersion, rosterVersion: current.rosterVersion,
      }, 200)
      return id
    }
    async function requestOffer(typedName, displayName) {
      await newProfile.check()
      await name.fill(typedName)
      await role(tokenGuest, 'button', 'Приєднатися').click()
      await tokenGuest.getByRole('alert').filter({ hasText: `Профіль «${displayName}»` }).waitFor()
      const option = role(tokenGuest, 'radio', displayName + ' Вільний')
      check(!await option.isChecked(), 'A conflict offer requires deliberate selection')
      await option.check()
    }
    // Name-conflict offers use a room that still accepts new-profile submissions.
    await tokenGuest.goto(invitationUrl)
    await requestOffer('ПРОФІЛЬ 1', 'Профіль 1')
    await changeFree('Профіль 1', 'Уточнений профіль')
    await confirm('Профіль 1').click()
    await rosterChanged.waitFor()
    await newProfile.check()
    check(await name.inputValue() === 'ПРОФІЛЬ 1', 'A stale name-conflict offer preserves the typed draft')
    await requestOffer('Уточнений профіль', 'Уточнений профіль')

    // This fixture seeds grandfathered claimed and free profiles using the local D1 adapter.
    // The real API retains its current 15-profile limit after the fixture returns.
    check(new globalThis.URL(base).hostname === '127.0.0.1', 'Use the disposable local fixture Worker')
    const seed = await owner.request.post(base + '/__fixture', {
      data: { action: 'room-roster-grow', room: room.id, value: '51' },
    })
    check(seed.status() === 204, 'Seed a legacy roster past both page boundaries')
    const overflow = await owner.request.post(base + root + '/participants', {
      headers: { Origin: base }, data: { displayName: 'Поза лімітом' },
    })
    check(overflow.status() === 409 && (await overflow.json()).error.code === 'roster_full', 'The current cap still blocks new profiles')
    await tokenGuest.setViewportSize({ width: 390, height: 850 })
    await tokenGuest.reload()
    const available = tokenGuest.getByRole('group', { name: 'Обери свій профіль' })
    const people = role(tokenGuest, 'region', 'Уже в кімнаті · 105')
    await people.waitFor()
    check(await available.getByRole('radio').count() === 50, 'First page has 50 free profiles')
    check(await newProfile.count() === 0, 'An oversized legacy roster offers existing profiles only')
    await role(tokenGuest, 'button', 'Показати ще учасників').click()
    await people.getByText('Claimed 051', { exact: true }).waitFor()
    const more = role(tokenGuest, 'button', 'Показати ще вільні профілі')
    await changeFree('Free 050')
    await more.click()
    await rosterChanged.waitFor()
    await role(tokenGuest, 'heading', 'Уже в кімнаті · 104').waitFor()
    await more.click()
    await more.waitFor({ state: 'hidden' })
    check(await available.getByRole('radio').count() === 52, 'Stale continuation refreshes the roster and the next read loads all remaining free profiles')
    check(await tokenGuest.evaluate(() => globalThis.document.documentElement.scrollWidth === globalThis.innerWidth), 'No mobile document overflow')

    const contestedName = 'Free 051'
    await role(tokenGuest, 'radio', contestedName + ' Вільний').check()
    await codeGuest.goto(base)
    await role(codeGuest, 'textbox', 'Є код кімнати?').fill(joinCode)
    await role(codeGuest, 'button', 'Приєднатися до кімнати').click()
    await role(codeGuest, 'heading', 'Уже в кімнаті · 104').waitFor()
    const codeChoice = role(codeGuest, 'radio', contestedName + ' Вільний')
    if (!await codeChoice.count()) await role(codeGuest, 'button', 'Показати ще вільні профілі').click()
    await codeChoice.check()
    await role(codeGuest, 'button', 'Приєднатися як ' + contestedName).click()
    await codeGuest.waitForURL(url => url.pathname === '/rooms/' + room.id)

    await confirm(contestedName).click()
    await tokenGuest.getByRole('alert').filter({ hasText: 'Цей профіль уже зайнято' }).waitFor()
    await role(tokenGuest, 'heading', 'Уже в кімнаті · 104').waitFor()
    check(await role(tokenGuest, 'radio', contestedName + ' Вільний').count() === 0, 'Claimed choice disappears after the real claim race')
    await more.click()
    await role(tokenGuest, 'radio', 'Free 049 Вільний').check()
    const renamedId = await changeFree('Free 049', 'Остаточний профіль')
    await confirm('Free 049').click()
    await rosterChanged.waitFor()
    await role(tokenGuest, 'heading', 'Уже в кімнаті · 104').waitFor()
    check(await confirm('Free 049').count() === 0, 'A stale profile choice never carries into the refreshed roster')
    const renamed = role(tokenGuest, 'radio', 'Остаточний профіль Вільний')
    await more.click()
    await renamed.check()
    const freshClaim = tokenGuest.waitForResponse(response => response.url() === base + '/api/invitations/join' && response.status() === 200)
    await confirm('Остаточний профіль').click()
    check((await (await freshClaim).json()).participantId === renamedId, 'Explicit fresh confirmation claims the same profile ID')
    await tokenGuest.waitForURL(url => url.pathname === '/rooms/' + room.id)
    return { directPreview: true, retry: true, memberRedirect: true, freeProfileCounts: [0, 1, 2], cancelWithoutJoining: true, codeAndToken: true,
      legacyProfiles: 105, claimedAndFreePagination: true, liveProfileCap: true, normalizedDuplicate: true, claimRace: true,
      draftRetained: true, staleContinuation: true, staleProfileClaim: true, staleConflictOffer: true }

  } finally { await Promise.all(contexts.map((context) => context.close())) }
}
