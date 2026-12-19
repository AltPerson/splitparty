// Exercise real Back entries while keeping every destructive request local to the test.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders, roomFixture) => {
  const { base, api, newTab, createSession, role, openRoomDialog, close } = roomFixture(page, financeHeaders)
  const name = 'Приватний вхід'
  const remove = 'Видалити кімнату'
  const preview = base + '/api/profile-access/preview'

  async function checkReturn(tab, endpoint, path, outcome) {
    const firstPreview = Promise.withResolvers()
    const deletion = Promise.withResolvers()
    const methods = []
    let previews = 0
    let privateReads = 0
    tab.on('request', request => {
      const url = new globalThis.URL(request.url())
      if (new globalThis.URL(tab.url()).pathname === path && url.pathname.startsWith('/api/') &&
          request.method() === 'GET') privateReads++
    })
    await tab.route(preview, async route => {
      if (++previews === 1) await firstPreview.promise
      await route.fulfill({ status: 404, json: { error: { code: 'not_found' } } })
    })
    await tab.route(endpoint, async route => {
      methods.push(route.request().method())
      if (outcome === 'pending') await deletion.promise
      await route.fulfill({ status: 503, json: { error: { code: 'room_operation_failed' } } })
    })

    try {
      // Privacy pushes a second entry. The failed preview replaces only that entry.
      const started = tab.waitForRequest(preview)
      await tab.goto(base + path + '#' + 'a'.repeat(43))
      await started
      await role(tab, 'button', 'Конфіденційність').click()
      await role(tab, 'dialog', 'Конфіденційність').waitFor()
      firstPreview.resolve()
      await tab.waitForURL(base + '/')
      const room = tab.locator('main .membership-enter')
      await room.waitFor()
      const dialog = await openRoomDialog(tab, remove)
      const sent = tab.waitForRequest(endpoint)
      await role(dialog, 'button', remove).click()
      await sent
      if (outcome === 'pending') await dialog.locator('button[aria-busy="true"]:disabled').waitFor()
      else await role(dialog, 'button', 'Перевірити стан').waitFor()

      const second = tab.waitForResponse(preview)
      await tab.goBack()
      await second
      await tab.waitForURL(base + '/')
      await room.waitFor()
      const revived = await dialog.isVisible()
      if (outcome === 'pending') {
        const delivered = tab.waitForResponse(endpoint)
        deletion.resolve()
        await (await delivered).finished()
      }
      await tab.locator('main .lifecycle-delete').waitFor({ state: 'attached' })
      if (revived || await dialog.count()) throw new Error('Private entry revived deletion confirmation')
      if (methods.join() !== 'POST') throw new Error('Unexpected deletion request')
      if (previews !== 2 || privateReads !== 0) throw new Error('Private preview was not isolated')
    } finally {
      firstPreview.resolve()
      deletion.resolve()
    }
  }

  try {
    const owner = await newTab()
    await createSession(owner)
    const created = await api(owner, '/api/rooms', 'POST', { name, displayName: 'Влад' })
    if (created.status() !== 201) throw new Error('Could not seed the owned room')
    const { room } = await created.json()
    const storageState = await owner.context().storageState()
    for (const path of ['/connect', '/recover']) {
      for (const outcome of ['pending', 'unknown']) {
        await checkReturn(await newTab({ storageState }), base + '/api/rooms/' + room.id + '/delete', path, outcome)
      }
    }
  } finally {
    await close()
  }
}
