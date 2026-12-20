// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders, roomFixture) => {
  const { base, api, role, newTab, createSession, openRoomDialog, close } = roomFixture(page, financeHeaders)
  const button = (scope, label) => role(scope, 'button', label)
  const field = (scope, label) => role(scope, 'textbox', label)
  const attempts = []

  async function openEditor(tab, action) {
    if (action === 'rename') {
      await button(tab, 'Вечір').click()
      return field(tab, 'Назва кімнати')
    }
    if (action === 'rename-profile' || action === 'people') {
      const people = await openRoomDialog(tab, 'Люди')
      const rename = 'Перейменувати вільний профіль'
      await button(people, action === 'people' ? 'Додати людину' : rename).click()
      return field(action === 'people' ? people : role(tab, 'dialog', rename), 'Ім’я або нікнейм')
    }
    await button(tab, 'Додати витрату').click()
    const draft = role(tab, 'dialog', 'Додати витрату')
    if (action === 'consumer') await button(draft, 'Додати до витрати').click()
    else {
      await field(draft, 'Сума').fill('10')
      await field(draft, 'Сума').press('Enter')
    }
    await button(tab, 'Додати нову людину').click()
    return field(role(tab, 'dialog', 'Як звати цю людину?'), 'Ім’я або нікнейм')
  }

  try {
    const owner = await newTab()
    await createSession(owner)
    const created = await api(owner, '/api/rooms', 'POST', { name: 'Вечір', displayName: 'Мая' })
    if (created.status() !== 201) throw new Error('Room setup failed')
    const { room } = await created.json()
    const path = '/api/rooms/' + room.id
    const added = await api(owner, path + '/participants', 'POST', { displayName: 'Іра' })
    if (added.status() !== 201) throw new Error('Profile setup failed')
    const storageState = await owner.context().storageState()
    for (const action of ['rename', 'rename-profile', 'people', 'consumer', 'payer']) {
      const tab = await newTab({ storageState })
      await tab.goto(base + '/rooms/' + room.id)
      const input = await openEditor(tab, action)
      await input.fill('Оля')
      const endpoint = base + path + '/' + (action.startsWith('rename') ? action : 'participants')
      const release = Promise.withResolvers()
      const attempt = { action, writes: 0 }
      attempts.push(attempt)
      await tab.route(endpoint, async route => {
        if (route.request().method() !== 'POST') return route.continue()
        attempt.writes++
        await release.promise
        await route.fulfill({ status: 400, json: { error: { code: 'invalid_request' } } })
      })
      try {
        const sent = tab.waitForRequest(request => request.url() === endpoint && request.method() === 'POST')
        const locked = await input.evaluate(async node => {
          const form = node.form
          const sheet = node.closest('dialog')
          const submit = () => form ? form.requestSubmit() :
            node.dispatchEvent(new globalThis.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
          submit()
          submit()
          // Inspect the first microtask after the two submissions, before a later task can mask a gap.
          await Promise.resolve()
          if (!sheet) return node.readOnly
          const cancel = new globalThis.Event('cancel', { cancelable: true })
          sheet.dispatchEvent(cancel)
          return node.readOnly && cancel.defaultPrevented && sheet.open && !sheet.classList.contains('closing')
        })
        await sent
        if (!locked || !await input.isVisible()) throw new Error('The editor unlocked before the write settled')
      } finally { release.resolve() }
      await tab.getByRole('alert').first().waitFor()
      if (attempt.writes !== 1) throw new Error('Expected exactly one write for ' + action)
    }
  } finally { await close() }
  // Earlier editors can still submit after their first alert while the next tab runs.
  for (const { action, writes } of attempts) {
    if (writes !== 1) throw new Error('Unexpected late POST for ' + action)
  }
}
