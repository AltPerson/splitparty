// A receipt from a previous screen must not answer the current form's membership check.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders, roomFixture) => {
  const { base, api, check, role, newTab, createSession, waitForRequestStage, close } = roomFixture(page, financeHeaders)
  const rooms = base + '/api/rooms'
  const join = base + '/api/invitations/join'
  const attempts = []

  async function createRoom(tab, name) {
    const response = await api(tab, '/api/rooms', 'POST', { name, displayName: 'Іра' })
    check(response.status() === 201, 'Created the parallel room')
    return response.json()
  }

  async function openJoin(tab, code, name) {
    await role(tab, 'textbox', 'Є код кімнати?').fill(code)
    await role(tab, 'button', 'Приєднатися до кімнати').click()
    await role(tab, 'textbox', 'Як тебе називати?').fill(name)
    return role(tab, 'button', 'Приєднатися')
  }

  async function holdJoin(tab) {
    const held = Promise.withResolvers()
    await tab.route(join, route => held.resolve(route), { times: 1 })
    return stage => waitForRequestStage(held.promise, stage)
  }

  async function holdMembershipReads(tab) {
    // Keep interception active while cancellation and the replacement GET overlap.
    const pendingRead = Promise.withResolvers()
    const replacement = Promise.withResolvers()
    const reads = [pendingRead, replacement]
    await tab.route(rooms, route => {
      const next = reads.shift()
      if (next) next.resolve(route)
      else return route.continue()
    })
    return { pendingRead, replacement }
  }

  const preview = base + '/api/invitations/preview'
  async function previewForm(tab, first) {
    const code = role(tab, 'textbox', 'Є код кімнати?')
    const submit = role(tab, 'button', 'Приєднатися до кімнати')
    let held
    await tab.route(preview, route => held ? held.resolve(route) : route.continue())
    async function holdPreview() {
      held = Promise.withResolvers()
      await submit.click()
      const route = await waitForRequestStage(held.promise, 'Missing code preview')
      held = undefined
      const response = await route.fetch()
      check(response.ok() && (await response.json()).room.id === first.room.id, 'Held a real preview')
      const request = route.request()
      const settled = Promise.race([
        tab.waitForEvent('requestfailed', event => event === request),
        tab.waitForEvent('requestfinished', event => event === request),
      ])
      return async (fail = false) => {
        await route.fulfill(fail ? { status: 503, json: { error: { code: 'unavailable' } } } : { response })
        await settled
        return request.failure()
      }
    }

    return { code, submit, holdPreview }
  }

  async function checkLocalDialogs(first, second) {
    const tab = await newTab()
    await createSession(tab)
    const own = await createRoom(tab, 'Дім')
    const joined = await api(tab, '/api/invitations/join', 'POST', { code: second.joinCode, displayName: 'Друг' })
    check(joined.ok(), 'Joined the neighboring room')
    const posts = []
    tab.on('request', request => {
      if (request.method() === 'POST' && request.url() !== preview) posts.push(request.url())
    })
    const { code, submit, holdPreview } = await previewForm(tab, first)
    await tab.goto(base)
    await code.fill(first.joinCode)

    const guide = 'Як користуватися'
    const remove = 'Видалити кімнату'
    const leave = 'Вийти'
    for (const [label, title] of [[leave, 'Вийти з кімнати?'], [guide, guide], [remove, 'Видалити кімнату?']]) {
      const dialog = role(tab, 'dialog', title)
      for (const fail of [false, true]) {
        const release = await holdPreview()
        await role(tab, label === guide ? 'link' : 'button', label).click()
        await dialog.waitFor()
        if (label === guide) await role(dialog, 'button', 'Далі').click()
        const aborted = await release(fail)
        check(aborted && tab.url() === base + '/' && await tab.locator('dialog[open]').count() === 1 &&
          await dialog.evaluate(node => node.contains(node.ownerDocument.activeElement)),
          'Only the current dialog owns Home and focus after preview ' + (fail ? 503 : 200) + ' — ' + label)
        if (label === guide) check(await dialog.getByText('2 / 6', { exact: true }).isVisible(), 'Keep the current step')
        if (!fail) await tab.keyboard.press('Escape')
        else await role(dialog, 'button', label === leave || label === remove ? 'Скасувати' : 'Закрити вікно').click()
        await dialog.waitFor({ state: 'hidden' })
        await submit.waitFor()
        check(!posts.length && await submit.isEnabled() && await code.inputValue() === first.joinCode &&
          !await tab.locator('#room-code-error').count(), 'No write, error or stale lock after ' + label)
      }
    }

    // Closing before the old response arrives cannot revive it.
    const late = await holdPreview()
    await role(tab, 'link', guide).click()
    await role(tab, 'dialog', guide).waitFor()
    await tab.keyboard.press('Escape')
    await submit.waitFor()
    const current = await holdPreview()
    check(await late() && await submit.isDisabled(), 'The old preview cannot finish a new one')
    await role(tab, 'button', remove).click()
    const deletion = role(tab, 'dialog', 'Видалити кімнату?')
    await role(deletion, 'button', remove).click()
    check(await current(), 'Confirmation did not revive the preview')
    await deletion.getByText('Дані кімнати повністю видалено.').waitFor()
    await role(deletion, 'button', 'Готово').click()
    await submit.waitFor()
    check(posts.length === 1 && posts[0] === rooms + '/' + own.room.id + '/delete' &&
      (await api(tab, '/api/rooms/' + second.room.id)).ok(), 'One deletion and neighboring membership intact')
    const fresh = await holdPreview()
    check(!await fresh(), 'A new request delivers its own preview after dismissal')
    await tab.waitForURL(base + '/join')
    await role(tab, 'textbox', 'Як тебе називати?').fill('Саша')
    await role(tab, 'button', 'Приєднатися').click()
    await tab.waitForURL(base + '/rooms/' + first.room.id)
    check(posts.length === 2 && posts[1] === join, 'Only an explicit fresh Join writes')
  }

  async function checkLatePreview(first, other, second) {
    const tab = await newTab()
    await createSession(tab)
    const path = '/api/rooms/' + second.room.id
    const joined = await api(tab, '/api/invitations/join', 'POST', { token: second.invitationUrl.split('#')[1], displayName: 'Гість' })
    const { participantId } = await joined.json()
    const expense = await api(other, path + '/expenses', 'POST', {
      description: 'Таксі', amount: 120, payerId: second.room.participantId, consumerIds: [participantId],
    })
    const { room } = await (await api(tab, path)).json()
    const left = await api(tab, path + '/membership', 'POST', {
      action: 'leave', actorVersion: room.membershipVersion, rosterVersion: room.rosterVersion,
    })
    check(joined.ok() && expense.ok() && left.ok(), 'Left a real room with a pending balance')
    const { code, submit, holdPreview } = await previewForm(tab, first)
    const create = role(tab, 'link', 'Створити кімнату')
    const draft = role(tab, 'textbox', 'Назва кімнати')
    const writes = []
    let previews = 0
    tab.on('request', request => {
      if (request.url() === preview) previews++
      if (request.method() === 'POST' && [join, rooms].includes(request.url())) writes.push(request.url())
    })

    await tab.goto(base)
    await create.waitFor()
    await code.fill(first.joinCode)
    const late = await holdPreview()
    await create.click()
    await draft.fill('Чернетка')
    const cancelled = await late()
    check(tab.url() === base + '/create' && await draft.isVisible() && await draft.inputValue() === 'Чернетка' &&
      await draft.evaluate(node => node === node.ownerDocument.activeElement) && cancelled,
      'Opening Create must abort the old preview without stealing the route, draft or focus')
    await draft.press('Escape')
    await submit.waitFor()
    check(await code.inputValue() === first.joinCode && await submit.isEnabled(), 'Escape keeps the guest code editable')

    const staleError = await holdPreview()
    await create.click()
    await draft.waitFor()
    await tab.goBack()
    await submit.waitFor()
    const current = await holdPreview()
    check(await staleError(true) && await submit.isDisabled() && await code.getAttribute('readonly') !== null &&
      !await tab.locator('#room-code-error').count(), 'Old error cannot finish a newer request')
    await tab.goForward()
    await draft.waitFor()
    check(await current(), 'The replacement preview also cancels')
    await draft.press('Escape')
    await submit.waitFor()

    for (const kind of ['calculations', 'return']) {
      const history = kind === 'calculations'
      const link = role(tab, 'link', history ? 'Переглянути розрахунки: Подорож' : 'Повернутися до кімнати: Подорож')
      const dialog = role(tab, 'dialog', history ? 'Мої розрахунки' : 'Повернутися до кімнати')
      for (const fail of [false, true]) {
        const release = await holdPreview()
        await link.click()
        await dialog.waitFor()
        const closeButton = role(dialog, 'button', 'Закрити вікно')
        await closeButton.focus()
        const aborted = await release(fail)
        check(tab.url() === base + '/#' + kind + '-' + second.room.id && await dialog.isVisible() &&
          await closeButton.evaluate(node => node.ownerDocument.activeElement === node) && aborted,
          'Obsolete code preview cannot take over ' + kind)
        await closeButton.press('Escape')
        await submit.waitFor()
        check(await code.inputValue() === first.joinCode && await submit.isEnabled() &&
          !await tab.locator('#room-code-error').count(), 'The same guest retains the Home draft after ' + kind)
      }
    }
    for (const label of ['Конфіденційність', 'Умови використання', 'Ліміти створення']) {
      const release = await holdPreview()
      await role(tab, 'button', label === 'Ліміти створення' ? label + ':' : label).click()
      const dialog = role(tab, 'dialog', label)
      await dialog.waitFor()
      check(await release() && tab.url() === base + '/' &&
        await dialog.evaluate(node => node.contains(node.ownerDocument.activeElement)), 'Keep notice ' + label)
      await tab.keyboard.press('Escape')
      await submit.waitFor()
    }
    await tab.evaluate(() => { globalThis.location.hash = 'my-rooms' })
    await tab.waitForURL(base + '/#my-rooms')
    const anchored = await holdPreview()
    await create.focus()
    check(!await anchored(true), 'The ordinary anchor keeps the Home form active')
    await tab.locator('#room-code-error').waitFor()
    const beforeReplacement = previews
    // Revalidation discovers the cookie switch before sending a credential for another guest.
    const replacement = await newTab()
    await createSession(replacement)
    await tab.context().clearCookies()
    await tab.context().addCookies(await replacement.context().cookies())
    await submit.click()
    await tab.locator('input[name=code]:not([readonly]):placeholder-shown').waitFor()
    check(tab.url() === base + '/#my-rooms' && previews === beforeReplacement && !writes.length, 'Guest B cannot see or submit guest A’s code')
    const fresh = await openJoin(tab, first.joinCode, 'Софія')
    await fresh.click()
    await tab.waitForURL(base + '/rooms/' + first.room.id)
    check(writes.length === 1 && writes[0] === join, 'Only a fresh explicit Join writes')
  }

  async function checkOverlap(first, second, action, name) {
    const tab = await newTab()
    const actor = await createSession(tab)
    const creating = action === 'create'
    const counts = { joins: 0, creates: 0, expectedJoins: creating ? 1 : 2 }
    attempts.push(counts)
    tab.on('request', request => {
      if (request.method() !== 'POST') return
      if (request.url() === join) counts.joins++
      if (request.url() === rooms) counts.creates++
    })

    const initial = tab.waitForResponse(rooms)
    await tab.goto(base)
    const initialList = await initial
    check(initialList.ok() && (await initialList.json()).rooms.length === 0, 'Cached the empty membership list')
    const firstSubmit = await openJoin(tab, first.joinCode, name)
    const pendingJoin = await holdJoin(tab)
    await firstSubmit.click()
    const late = await pendingJoin('Missing first Join')
    await tab.goBack()
    await tab.waitForURL(base + '/')
    await tab.getByRole('dialog').waitFor({ state: 'hidden' })

    // The newer form must discover this room via GET, without seeing its receipt.
    let target, submit
    if (creating) {
      await role(tab, 'link', 'Створити кімнату').click()
      await role(tab, 'textbox', 'Назва кімнати').fill('Чернетка')
      await role(tab, 'textbox', 'Як тебе називати?').fill('Іра')
      submit = role(tab, 'button', 'Створити кімнату')
      target = (await createRoom(tab, 'Інша вкладка')).room
    } else {
      target = second.room
      submit = await openJoin(tab, second.joinCode, name)
    }
    const { pendingRead, replacement } = await holdMembershipReads(tab)
    const pendingWrite = creating ? null : await holdJoin(tab)
    await submit.click()
    if (pendingWrite) {
      const write = await pendingWrite('Missing second Join')
      const response = await write.fetch()
      check(response.status() === 201 && (await response.json()).roomId === target.id, 'Committed the second Join')
      await write.abort()
    }
    const held = await waitForRequestStage(pendingRead.promise, 'Missing current membership check')
    const before = await held.fetch()
    check(held.request().method() === 'GET' && held.request().headers()['x-expected-guest-id'] === actor &&
      (await before.json()).rooms.some(room => room.id === target.id), 'The held GET already contains the target')

    const receipt = await late.fetch()
    check(receipt.status() === 201 && (await receipt.json()).roomId === first.room.id, 'Committed the first Join last')
    await late.fulfill({ response: receipt })
    const fresh = await waitForRequestStage(replacement.promise, 'No replacement GET after the first Join')
    check(counts.creates === 0, 'A late Join cannot authorize a speculative Create POST')
    check(fresh.request().method() === 'GET' && fresh.request().headers()['x-expected-guest-id'] === actor,
      'The replacement is a read for the same guest')
    await held.fulfill({ response: before })
    check(await submit.isDisabled(), 'The old empty list cannot authorize another write')

    if (action === 'failed refresh') {
      await fresh.fulfill({ status: 400, json: { error: { code: 'invalid_request' } } })
      const retry = role(tab, 'button', 'Перевірити мої кімнати')
      await retry.waitFor()
      check(await submit.isDisabled(), 'Failed refresh permits only a read')
      const retryRead = tab.waitForResponse(rooms)
      await retry.click()
      const result = await retryRead
      check(result.request().method() === 'GET' && result.ok() &&
        (await result.json()).rooms.some(room => room.id === target.id), 'Retry reads the committed room')
    } else {
      const result = await fresh.fetch()
      const list = (await result.json()).rooms
      check(result.ok() && list.some(room => room.id === first.room.id) && list.some(room => room.id === target.id),
        'The replacement includes both commits')
      await fresh.fulfill({ response: result })
    }
    const link = role(tab, 'link', 'Відкрити кімнату · ' + target.name)
    await link.waitFor()
    await submit.and(tab.locator('button:not([aria-busy])')).waitFor()
    check(await link.getAttribute('href') === '/rooms/' + target.id && await submit.isDisabled(),
      'The newer form offers the committed room and stays locked')
  }

  try {
    const owner = await newTab()
    const other = await newTab()
    await createSession(owner)
    await createSession(other)
    const first = await createRoom(owner, 'Вечір')
    const second = await createRoom(other, 'Подорож')
    await checkLocalDialogs(first, second)
    await checkLatePreview(first, other, second)
    await checkOverlap(first, second, 'join', 'Мая')
    await checkOverlap(first, second, 'create', 'Оля')
    await checkOverlap(first, second, 'failed refresh', 'Ніна')
  } finally {
    await close()
  }
  for (const { joins, creates, expectedJoins } of attempts) {
    check(joins === expectedJoins && creates === 0, 'No replay or speculative Create through context closure')
  }
}
