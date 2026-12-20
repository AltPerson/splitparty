// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders, roomFixture) => {
  const { base, role, api, check, newTab, close } = roomFixture(page, financeHeaders)
  const press = (scope, name) => role(scope, 'button', name).press('Enter')
  const fill = (scope, name, value) => role(scope, 'textbox', name).fill(value)
  const read = async (tab, path) => {
    const response = await api(tab, path)
    check(response.status() === 200, 'Worker read succeeded')
    return response.json()
  }

  try {
    const owner = await newTab()
    const member = await newTab()
    await owner.goto(base + '/create')
    await fill(owner, 'Назва кімнати', 'Подорож')
    await fill(owner, 'Як тебе називати?', 'Іра')
    await press(owner, 'Створити кімнату')
    await role(owner, 'heading', 'Подорож').waitFor()
    const path = '/api' + new globalThis.URL(owner.url()).pathname
    const { joinCode } = await read(owner, path + '/invitation')

    await member.goto(base)
    await fill(member, 'Є код кімнати?', joinCode)
    await press(member, 'Приєднатися до кімнати')
    await fill(member, 'Як тебе називати?', 'Данило')
    await press(member, 'Приєднатися')
    await member.waitForURL(owner.url())
    await role(member, 'heading', 'Подорож').and(member.locator(':focus')).waitFor({ timeout: 5000 })
    await press(member, 'Додати витрату')
    const draft = role(member, 'dialog', 'Додати витрату')
    await fill(draft, 'Назва витрати', 'Квитки')
    await fill(draft, 'Сума', '10,03')
    await press(draft, 'Додати до витрати')
    const picker = role(member, 'dialog', 'Хто ділить витрату?')
    await press(picker, 'Додати нову людину')
    const profile = role(member, 'dialog', 'Як звати цю людину?')
    await fill(profile, 'Ім’я або нікнейм', 'Мая')
    await press(profile, 'Додати')
    await profile.waitFor({ state: 'hidden' })
    await press(picker, 'Готово')
    await picker.waitFor({ state: 'hidden' })
    await press(draft, 'Зберегти витрату')
    await draft.waitFor({ state: 'hidden' })

    const { room, participants } = await read(owner, path)
    const payer = (await read(member, path)).room.participantId
    const maya = participants.find(person => person.displayName === 'Мая')
    check(maya && !maya.claimed && payer !== room.participantId, 'Independent members and a free profile')
    const { expenses } = await read(owner, path + '/expenses')
    check(expenses.length === 1, 'Exactly one persisted expense')
    const [expense] = expenses
    check(expense.description === 'Квитки' && expense.amount === 1003, 'Exact purchase and minor units')
    check(expense.payerId === payer, 'The member paid')
    const expected = [room.participantId, payer, maya.id]
    check(expense.consumerIds.length === expected.length && expected.every(id => expense.consumerIds.includes(id)),
      'Both members and the new profile share the expense')

    await owner.reload()
    const card = owner.locator('.expense-card').filter({ has: role(owner, 'heading', 'Квитки') })
    await card.getByText('10,03 ₴', { exact: true }).waitFor()
    return true
  } finally {
    await close()
  }
}
