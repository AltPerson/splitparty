// Live roster, free profiles, claim and delete cancellation on a disposable Worker.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders, roomFixture) => {
  const { base, check, role, newTab, openRoomDialog, close } = roomFixture(page, financeHeaders)
  const get = (tab, path) => tab.request.get(base + path)
  const join = async (tab, code) => {
    await tab.goto(base)
    await role(tab, 'textbox', 'Є код кімнати?').fill(code)
    await role(tab, 'button', 'Приєднатися до кімнати').press('Enter')
    await role(tab, 'heading', 'Приєднатися до кімнати').waitFor()
  }
  const roomName = 'Кімната для відновлення'
  try {
    const owner = await newTab({ width: 1440, height: 844 })
    const member = await newTab({ width: 390, height: 844 })
    const claimant = await newTab({ width: 320, height: 844 })
    await owner.goto(base)
    await role(owner, 'link', 'Створити кімнату').click()
    await role(owner, 'textbox', 'Назва кімнати').fill(roomName)
    await role(owner, 'textbox', 'Як тебе називати?').fill('Іра')
    await role(owner, 'button', 'Створити кімнату').press('Enter')
    await role(owner, 'heading', roomName).waitFor()
    const peopleTrigger = owner.getByRole('button', { name: /^Люди,/ })
    for (const width of [2560, 1440, 390]) {
      await owner.setViewportSize({ width, height: 844 })
      const roster = await openRoomDialog(owner, 'Люди')
      const bounds = await roster.boundingBox()
      check(bounds.x >= 0 && bounds.y >= 0 && bounds.x + bounds.width <= width + 1 &&
        bounds.y + bounds.height <= 845, 'Live roster fits at ' + width + 'px')
      await owner.keyboard.press('Escape')
      await roster.waitFor({ state: 'hidden' })
      check(await peopleTrigger.evaluate((node) => node.ownerDocument.activeElement === node), 'Focus returns to roster trigger')
    }
    await owner.setViewportSize({ width: 1440, height: 844 })
    const roomPath = new globalThis.URL(owner.url()).pathname
    const roomApi = '/api' + roomPath
    const { joinCode } = await (await get(owner, roomApi + '/invitation')).json()

    await join(member, joinCode)
    const createProfile = role(member, 'radio', 'Створити свій профіль')
    if (await createProfile.count()) await createProfile.check()
    await role(member, 'textbox', 'Як тебе називати?').fill('Данило')
    await role(member, 'button', 'Приєднатися').press('Enter')
    await member.waitForURL((url) => url.pathname === roomPath)
    await role(member, 'heading', roomName).waitFor()
    check(await role(member, 'button', 'Видалити кімнату').count() === 0, 'Regular member has no delete action')
    check(await role(member, 'button', 'Запросити друзів').count() === 1, 'Regular member can share the invitation')
    check((await role(member, 'button', 'Люди, 2 людини. Зайнято профілів: 2 з 15').innerText()).endsWith('2/15'), 'Roster action shows occupied profile slots')
    const addition = await openRoomDialog(member, 'Люди')
    let additions = 0
    member.on('request', request => {
      if (request.method() === 'POST' && request.url() === base + roomApi + '/participants') additions++
    })
    await role(addition, 'button', 'Додати людину').click()
    await role(addition, 'textbox', 'Ім’я або нікнейм').fill('Софія')
    await role(addition, 'button', 'Додати').press('Enter')
    await addition.getByRole('status').filter({ hasText: 'Людину додано' }).waitFor()
    check(await role(addition, 'button', 'Додано').isDisabled(), 'Confirmed addition temporarily blocks the submit action')
    const name = role(addition, 'textbox', 'Ім’я або нікнейм')
    await name.fill('Друге ім’я')
    const forcedDuringCooldown = await addition.locator('form').evaluate(form => {
      const coolingDown = form.querySelector('button[type="submit"]').getAttribute('aria-disabled') === 'true'
      form.requestSubmit()
      return coolingDown
    })
    check(forcedDuringCooldown, 'The forced submit must occur during the cooldown')
    await role(addition, 'button', 'Додати').waitFor()
    check(additions === 1 && await role(addition, 'button', 'Додати').isEnabled(), 'Only one add before the cooldown ends')
    await name.fill('СОФІЯ')
    await role(addition, 'button', 'Додати').press('Enter')
    await addition.getByRole('alert').filter({ hasText: 'Таке ім’я вже є' }).waitFor()
    check(additions === 2, 'The explicit duplicate attempt is the second request')
    await member.keyboard.press('Escape')
    await addition.waitFor({ state: 'hidden' })
    const people = await openRoomDialog(member, 'Люди')
    check(await role(people, 'button', 'Додати людину').count() === 1, 'Add person is available from the roster')
    const freeProfile = people.locator('li').filter({ hasText: 'Софія' })
    await freeProfile.getByText('Вільний профіль').waitFor()
    await people.locator('li').filter({ hasText: 'Я' }).getByText('У кімнаті').waitFor()
    await member.screenshot({ path: '05b2-roster-390.png', animations: 'disabled' })
    await member.keyboard.press('Escape')

    await join(claimant, joinCode)
    await role(claimant, 'radio', 'Софія Вільний').check()
    await role(claimant, 'button', 'Приєднатися як Софія').press('Enter')
    await claimant.waitForURL((url) => url.pathname === roomPath)
    await role(claimant, 'heading', roomName).waitFor()
    const ownerRoster = await openRoomDialog(owner, 'Люди')
    await ownerRoster.locator('li').filter({ hasText: 'Софія' }).getByText('У кімнаті').waitFor()
    await owner.keyboard.press('Escape')

    const closure = await openRoomDialog(owner, 'Видалити кімнату')
    await role(closure, 'button', 'Скасувати').press('Enter')
    await closure.waitFor({ state: 'hidden' })
    check((await (await get(owner, roomApi)).json()).room.closedAt === null, 'Cancel leaves the room open')
    await claimant.reload()
    await role(claimant, 'heading', roomName).waitFor()

    return { roomManagement: true, liveRoster: [390, 1440, 2560], viewports: [320, 390, 1440] }
  } finally {
    await close()
  }
}
