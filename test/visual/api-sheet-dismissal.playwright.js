// Real keyboard activation during the exit animation, against disposable local rooms.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders, roomFixture) => {
  const { base, check, role, api, newTab, createSession, openRoomDialog, hold, checkLockedSheet, waitForRequestStage, close } = roomFixture(page, financeHeaders)
  const button = (scope, name) => role(scope, 'button', name)
  const nameField = dialog => role(dialog, 'textbox', 'Ім’я або нікнейм')
  const writes = []

  async function dismiss(tab, dialog, control) {
    await control.focus()
    await control.evaluate(node => {
      globalThis.enterDuringExit = false
      node.addEventListener('keydown', event => {
        if (event.key !== 'Enter') return
        const sheet = node.closest('dialog')
        globalThis.enterDuringExit = sheet.matches('[open].closing') &&
          sheet.getAnimations().some(animation => animation.playState === 'running')
      })
    })
    await tab.keyboard.press('Escape')
    await tab.keyboard.press('Enter')
    await dialog.waitFor({ state: 'detached' })
    check(await tab.evaluate(() => globalThis.enterDuringExit), 'Enter reached the focused control during animated exit')
    if (writes.length) throw new Error('Dismissed controls must not send any write')
  }

  try {
    const creator = await newTab()
    await createSession(creator)
    await creator.emulateMedia({ reducedMotion: 'no-preference' })
    await creator.goto(base)
    let creates = 0
    creator.on('request', request => {
      if (request.url() === base + '/api/rooms' && request.method() === 'POST') creates++
    })
    const create = 'Створити кімнату'
    const draft = role(creator, 'dialog', create)
    const participant = role(draft, 'textbox', 'Як тебе називати?')
    async function fillDraft() {
      await role(creator, 'link', create).click()
      await role(draft, 'textbox', 'Назва кімнати').fill('Поїздка')
      await participant.fill('Мая')
    }
    await fillDraft()
    await dismiss(creator, draft, participant)
    await fillDraft()
    if (creates) throw new Error('Dismissed draft created a room')
    const creation = await hold(creator, '/api/rooms', { method: 'POST' })
    try {
      await participant.press('Enter')
      const status = await waitForRequestStage(creation.received, 'Missing create POST receipt')
      check(status === 201, 'One create reached the Worker')
      await creator.keyboard.press('Escape')
      await participant.press('Enter')
      check(await draft.isVisible() && await button(draft, create).isDisabled() && await participant.getAttribute('readonly') !== null,
        'Pending creation stays locked')
    } finally { creation.release() }
    await creator.waitForURL('**/rooms/*')
    if (creates !== 1) throw new Error('Repeated room creation')

    const owner = await newTab({ width: 1440, height: 900 })
    const member = await newTab({ width: 390, height: 844 })
    for (const tab of [owner, member]) {
      await createSession(tab)
      await tab.emulateMedia({ reducedMotion: 'no-preference' })
      tab.on('request', request => {
        if (request.method() !== 'GET' && request.url().startsWith(base + '/api/rooms/')) writes.push(request.url())
      })
    }
    const created = await api(owner, '/api/rooms', 'POST', { name: 'Вечір', displayName: 'Яна' })
    check(created.status() === 201, 'Owner created the room')
    const { room, invitationUrl } = await created.json()
    const root = '/api/rooms/' + room.id
    const url = base + '/rooms/' + room.id
    const token = new globalThis.URL(invitationUrl).hash.slice(1)
    const joined = await api(member, '/api/invitations/join', 'POST', { token, displayName: 'Іра' })
    check(joined.status() === 201, 'Second guest joined')
    const free = await api(owner, root + '/participants', 'POST', { displayName: 'Степан' })
    check(free.status() === 201, 'Available profile created')

    // Intercept unintended writes. Deliberate writes below use local D1.
    for (const tab of [owner, member]) {
      await tab.route(base + root + '/*', route =>
        route.request().method() === 'GET' ? route.continue() : route.fulfill({ status: 400, json: { error: { code: 'invalid_request' } } }))
    }
    const removeRoom = 'Видалити кімнату'
    await owner.goto(base + '/#my-rooms')
    const deletion = await openRoomDialog(owner, removeRoom)
    await dismiss(owner, deletion, button(deletion, removeRoom))
    check(await button(owner, removeRoom).evaluate(node => node.matches(':focus')), 'Delete trigger regained focus')
    await owner.goto(url)
    await openRoomDialog(owner, removeRoom)
    await dismiss(owner, deletion, button(deletion, removeRoom))

    const people = role(owner, 'dialog', 'Люди')
    async function fillPerson() {
      await openRoomDialog(owner, 'Люди')
      await button(people, 'Додати людину').click()
      await nameField(people).fill('Оля')
    }
    await fillPerson()
    await dismiss(owner, people, nameField(people))

    await fillPerson()
    // requestSubmit bypasses the implicit submit button click.
    await people.locator('form').evaluate(form => {
      form.addEventListener('keydown', event => {
        if (event.key === 'Enter') form.requestSubmit()
      })
    })
    await dismiss(owner, people, nameField(people))

    await openRoomDialog(owner, 'Люди')
    const rename = 'Перейменувати вільний профіль'
    await button(people, rename).click()
    const editor = role(owner, 'dialog', rename)
    await nameField(editor).fill('Степанко')
    await dismiss(owner, editor, nameField(editor))
    for (const action of ['Видалити вільний профіль', 'Видалити учасника']) {
      await button(people, action).click()
      const confirmation = role(owner, 'dialog', action + '?')
      await dismiss(owner, confirmation, button(confirmation, action))
    }
    await owner.keyboard.press('Escape')
    await people.waitFor({ state: 'detached' })

    await member.goto(url)
    await button(member, 'Вийти').click()
    const leave = role(member, 'dialog', 'Вийти з кімнати?')
    await leave.locator('button:enabled').filter({ hasText: 'Вийти' }).waitFor()
    await dismiss(member, leave, button(leave, 'Вийти'))

    await owner.unroute(base + root + '/*')
    await fillPerson()
    const addition = await hold(owner, root + '/participants', { method: 'POST' })
    try {
      await nameField(people).press('Enter')
      await checkLockedSheet(owner, people)
      await people.locator('form').evaluate(form => form.requestSubmit())
      check(await addition.received === 201, 'Deliberate addition committed')
    } finally {
      addition.release()
    }
    await people.getByRole('status').filter({ hasText: 'Людину додано' }).waitFor()
    check(writes.length === 1 && writes[0] === base + root + '/participants', 'Exactly one addition')
    // A success notice can render before the write lock has been released.
    await people.locator('button[aria-label="Закрити вікно"]:enabled').waitFor()
    await owner.mouse.click(48, 48)
    await people.waitFor({ state: 'detached' })

    await openRoomDialog(owner, removeRoom)
    const path = root + '/delete'
    const pending = await hold(owner, path, { method: 'POST' })
    try {
      await button(deletion, removeRoom).press('Enter')
      await checkLockedSheet(owner, deletion)
      await owner.keyboard.press('Enter')
      await button(deletion, removeRoom).evaluate(node => node.click())
      check(await button(deletion, removeRoom).isDisabled(), 'Pending deletion stays locked')
      check(await pending.received === 200, 'Disposable room deleted')
    } finally {
      pending.release()
    }
    await button(deletion, 'Готово').click()
    await deletion.waitFor({ state: 'detached' })
    check(writes.length === 2 && writes[1] === base + path, 'Exactly one deliberate deletion completed')
  } finally {
    await close()
  }
}
