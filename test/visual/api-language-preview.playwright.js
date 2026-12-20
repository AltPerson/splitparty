// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner
async (page, financeHeaders, roomFixture) => {
  const origin = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const english = await browser.newContext({ locale: 'en-GB', viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true })
  const fallback = await browser.newContext({ locale: 'fr-FR' })
  const languageTrigger = tab => tab.locator('footer').getByRole('button', { name: /^(Language|Мова)$/, includeHidden: true })
  const languageNames = { uk: 'Українська', en: 'English' }

  async function chooseLanguage(tab, current, next) {
    const options = tab.locator('.language-options')
    await languageTrigger(tab).click()
    await options.waitFor()
    await options.getByRole('button', { name: languageNames[current], exact: true, pressed: true }).waitFor()
    await options.getByRole('button', { name: languageNames[next], exact: true, pressed: false }).click()
    await options.waitFor({ state: 'hidden' })
    if (await tab.locator('html').getAttribute('lang') !== next) throw new Error('The selected language was not applied')
  }

  try {
    const tab = await english.newPage()
    await tab.goto(origin)
    if (globalThis.process.env.VITE_LANGUAGE_PREVIEW !== '1') {
      await tab.getByRole('heading', { name: 'Спільні витрати з друзями' }).waitFor()
      if (await languageTrigger(tab).count() || await tab.locator('.language-options').count()) {
        throw new Error('The unfinished language preview is present in the default build')
      }
      return
    }

    await tab.getByRole('heading', { name: 'Shared expenses with friends' }).waitFor()
    await chooseLanguage(tab, 'en', 'uk')
    await tab.reload()
    await tab.getByRole('heading', { name: 'Спільні витрати з друзями' }).waitFor()
    if (await tab.locator('html').getAttribute('lang') !== 'uk') throw new Error('Stored Ukrainian selection was lost')
    await chooseLanguage(tab, 'uk', 'en')
    await tab.getByRole('textbox', { name: 'Have a room code?' }).fill('K7M4-P9TX')
    await tab.getByRole('button', { name: 'Join a room' }).click()
    await tab.getByRole('alert').filter({ hasText: 'Room unavailable.' }).waitFor()
    await chooseLanguage(tab, 'en', 'uk')
    await tab.getByRole('alert').filter({ hasText: 'Кімната недоступна.' }).waitFor()
    await chooseLanguage(tab, 'uk', 'en')
    await tab.getByRole('link', { name: 'Create a room' }).click()
    const creation = tab.getByRole('dialog', { name: 'Create a room' })
    await creation.getByLabel('Room name', { exact: true }).fill('Друзі QA')
    await creation.getByLabel('What should we call you?', { exact: true }).fill('Оля QA')
    const currency = creation.getByLabel('Currency', { exact: true })
    const options = await currency.locator('option').allTextContents()
    if (options.join('|') !== '₴ Ukrainian hryvnia · UAH|€ Euro · EUR|$ US dollar · USD|zł Polish złoty · PLN') {
      throw new Error('Currency options are not localized in English')
    }
    await currency.selectOption('EUR')
    await tab.screenshot({ path: 'room-currency-en.png' })
    await creation.getByRole('button', { name: 'Create a room', exact: true }).click()
    await tab.getByRole('heading', { name: 'Друзі QA', exact: true }).waitFor()
    await tab.getByRole('button', { name: 'Add an expense', exact: true }).waitFor()
    if (await tab.locator('.live-room-badges').getByText(/EUR|€/).count()) throw new Error('Currency appears beside the room status')
    await tab.getByRole('button', { name: 'Add an expense', exact: true }).click()
    const euroExpense = tab.getByRole('dialog', { name: 'Add an expense', exact: true })
    await euroExpense.locator('.currency-suffix').filter({ hasText: '€' }).waitFor()
    await euroExpense.getByRole('button', { name: 'Close dialog', exact: true }).click()
    await euroExpense.waitFor({ state: 'hidden' })
    await tab.getByRole('button', { name: 'Invite friends', exact: true }).click()
    const invite = tab.getByRole('dialog', { name: 'Invite friends', exact: true })
    await invite.getByRole('button', { name: 'Copy code', exact: true }).waitFor()
    await invite.getByText('Scan to open the invitation.', { exact: true }).waitFor()
    await invite.getByRole('button', { name: 'Close dialog', exact: true }).click()
    await tab.getByRole('button', { name: 'Profile access', exact: true }).click()
    const access = tab.getByRole('dialog', { name: 'Profile access', exact: true })
    await access.getByRole('button', { name: /Connect a device/ }).waitFor()
    await access.getByRole('button', { name: 'Close dialog', exact: true }).click()
    const roomList = await english.newPage()
    await roomList.goto(origin + '/#my-rooms')
    await roomList.getByRole('img', { name: '1 person: Оля QA', exact: true }).waitFor()
    await roomList.close()
    await chooseLanguage(tab, 'en', 'uk')
    await tab.getByRole('button', { name: 'Додати витрату', exact: true }).waitFor()
    await tab.getByRole('heading', { name: 'Друзі QA', exact: true }).waitFor()

    const { api, check } = roomFixture(page, financeHeaders)
    const path = '/api' + new globalThis.URL(tab.url()).pathname
    const { room } = await (await api(tab, path)).json()
    const consumerIds = [room.participantId]
    for (const displayName of ['Max', 'Ada', 'Emma', 'Tom']) {
      const profile = await api(tab, path + '/participants', 'POST', { displayName })
      check(profile.ok(), 'Profile setup')
      consumerIds.push((await profile.json()).id)
    }
    for (const [index, description] of ['Groceries from the market', 'Tea', 'Fruit', 'Taxi', 'Lunch'].entries()) {
      const expense = await api(tab, path + '/expenses', 'POST', {
        description, amount: 85000, payerId: index ? room.participantId : consumerIds[1], consumerIds: index ? consumerIds : consumerIds.slice(0, 4),
      })
      check(expense.ok(), 'Expense setup')
    }
    await tab.reload()
    await chooseLanguage(tab, 'uk', 'en')
    await tab.getByRole('heading', { name: 'Друзі QA', exact: true }).waitFor()
    await tab.getByRole('heading', { name: 'Groceries from the market', exact: true }).waitFor()
    await tab.getByText('4 people · including the payer', { exact: true }).waitFor()
    await tab.getByRole('button', { name: 'Add an expense', exact: true }).click()
    const add = tab.getByRole('dialog', { name: 'Add an expense', exact: true })
    await add.getByRole('button', { name: 'Choose people', exact: true }).click()
    const picker = tab.getByRole('dialog', { name: 'Who shares this expense?', exact: true })
    await picker.getByRole('button', { name: 'Clear all', exact: true }).click()
    if (await picker.getByRole('checkbox', { checked: true }).count()) throw new Error('Clear all did not clear the people picker')
    await picker.getByRole('button', { name: 'Select all', exact: true }).click()
    if (await picker.getByRole('checkbox', { checked: true }).count() !== 5) throw new Error('Select all did not select all people')
    await picker.getByRole('button', { name: 'Done', exact: true }).click()
    await picker.waitFor({ state: 'hidden' })
    await add.getByRole('button', { name: 'Close dialog', exact: true }).click()
    await tab.getByRole('button', { name: 'Edit expense: Groceries from the market', exact: true }).click()
    const edit = tab.getByRole('dialog', { name: 'Edit expense', exact: true })
    await edit.getByRole('textbox', { name: 'Expense name', exact: true }).fill('Мій власний опис')
    await edit.getByRole('button', { name: 'Save changes', exact: true }).click()
    await tab.getByRole('heading', { name: 'Мій власний опис', exact: true }).waitFor()
    await tab.getByRole('button', { name: 'Settle all' }).click()
    await tab.getByRole('dialog', { name: 'Settle all expenses?' }).getByRole('button', { name: 'Confirm settlement' }).click()
    await tab.getByRole('button', { name: 'Settled expenses · 5' }).waitFor()
    await tab.getByRole('button', { name: 'My balances', exact: true }).click()
    await tab.getByRole('dialog', { name: 'My balances' }).getByText('Owed to me', { exact: true }).waitFor()
    await tab.getByRole('button', { name: 'Close dialog', exact: true }).click()
    await chooseLanguage(tab, 'en', 'uk')
    await tab.getByRole('heading', { name: 'Друзі QA', exact: true }).waitFor()
    await tab.getByRole('button', { name: 'Вже пораховані · 5' }).waitFor()

    const unsupported = await fallback.newPage()
    await unsupported.goto(origin)
    await unsupported.getByRole('heading', { name: 'Спільні витрати з друзями' }).waitFor()
    if (await unsupported.locator('html').getAttribute('lang') !== 'uk') {
      throw new Error('An unsupported locale did not fall back to Ukrainian')
    }
    await unsupported.route('**/api/session', route => route.fulfill({
      status: 503,
      json: { error: { code: 'temporary_test_failure' } },
    }))
    await unsupported.reload()
    await unsupported.getByText('Сервіс поки недоступний. Спробуй ще раз.', { exact: true }).waitFor()
    await chooseLanguage(unsupported, 'uk', 'en')
    await unsupported.getByText('The service is temporarily unavailable. Try again.', { exact: true }).waitFor()

    // A failed receiving-session check must never leave a private retry on landing.
    await unsupported.route('**/api/profile-access/preview', route => route.fulfill({
      status: 503, json: { error: { code: 'temporary_test_failure' } },
    }))
    for (const en of [true, false]) {
      if (!en) await chooseLanguage(unsupported, 'en', 'uk')
      const status = unsupported.getByRole('region', { name: en ? 'Page status' : 'Стан відкриття сторінки' })
      const reason = en ? 'The service is temporarily unavailable.' : 'Сервіс поки недоступний.'
      await unsupported.goto(origin + '/rooms/56c780fb-7d23-4b7f-8983-cd4f011da698')
      await status.getByText(reason, { exact: true }).waitFor()
      await status.getByRole('button', { name: en ? 'Try again' : 'Спробувати ще раз', exact: true }).waitFor()

      await unsupported.goto(origin + '/recover#' + 'Z'.repeat(43))
      const guidance = en ? 'Open the original private link again.' : 'Відкрий початкове приватне посилання ще раз.'
      await status.getByText(reason + ' ' + guidance, { exact: true }).waitFor()
      if (unsupported.url() !== origin + '/' || await status.getByRole('button').count()) {
        throw new Error('Unverified receiver kept a private action or URL')
      }
    }
  } finally {
    await english.close()
    await fallback.close()
  }
}
