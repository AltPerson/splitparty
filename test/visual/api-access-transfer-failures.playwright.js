// Real replacement cooldown, lost issuance and redemption receipts, and concurrent redemption.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders, roomFixture) => {
  const { base, check, role, api, newTab, createSession, openRoomDialog, hold, checkLockedSheet, close } = roomFixture(page, financeHeaders)

  const checkLockedNavigation = async (tab, url) => {
    await tab.getByRole('status').filter({ hasText: 'Відновлюємо' }).waitFor()
    const modal = role(tab, 'dialog', 'Відновити доступ')
    const cancel = role(modal, 'button', 'Скасувати')
    check(await cancel.isDisabled(), 'Cancellation is disabled during redemption')
    await tab.keyboard.press('Escape')
    const afterEscape = await tab.evaluate(() => ({
      path: globalThis.location.pathname,
      dialogOpen: globalThis.document.querySelector('.recovery-prompt')?.hasAttribute('open') ?? false,
    }))
    check(tab.url() === url && await modal.isVisible(), 'Escape cannot dismiss the active modal during redemption ' + JSON.stringify(afterEscape))
    await cancel.evaluate((button) => button.click())
    check(tab.url() === url && await modal.isVisible(), 'The disabled cancel control cannot navigate during redemption')
    await tab.mouse.click(tab.viewportSize().width / 2, 2)
    check(tab.url() === url && await modal.isVisible(), 'The backdrop cannot dismiss an in-flight redemption')
    check(await tab.locator('header .brand').evaluate((link) => {
      link.focus()
      return link.closest('[inert]') !== null && link.ownerDocument.activeElement !== link
    }), 'The underlying home is inert while recovery is open')
  }
  const issue = async (tab) => {
    const result = await api(tab, '/api/recovery', 'POST')
    check(result.status() === 201, 'Worker issued a private recovery credential')
    return (await result.json()).recoveryUrl
  }
  const recoverApi = (tab, url) =>
    api(tab, '/api/recovery/redeem', 'POST', { token: new globalThis.URL(url).hash.slice(1) })

  try {
    const owner = await newTab()
    const other = await newTab()
    const racingIssuer = await newTab()
    const raceA = await newTab()
    const raceB = await newTab()
    const firstGuest = await createSession(owner)
    const otherGuest = await createSession(other)
    check((await api(other, '/api/recovery', 'DELETE')).status() === 204, 'Identity without memberships can still revoke a credential through the API')
    // Both guests share a room. A failed reconciliation must preserve the unrelated guest.
    const created = await api(owner, '/api/rooms', 'POST', { name: 'Кімната зі збоями', displayName: 'Іра' })
    check(created.status() === 201, 'Created room for access recovery')
    const { room, joinCode } = await created.json()
    const joined = await api(other, '/api/invitations/join', 'POST', { code: joinCode, displayName: 'Оля' })
    check(joined.status() === 201, 'The unrelated guest has independent access')
    await owner.goto(base + '/rooms/' + room.id)
    await role(owner, 'heading', room.name).waitFor()

    const old = await issue(owner)
    const modes = await openRoomDialog(owner, 'Доступ до профілю')
    const recovery = role(owner, 'dialog', 'Перенесення доступу')
    const delayedIssue = await hold(owner, '/api/profile-access', { loseResponse: true, method: 'POST' })
    try {
      await role(modes, 'button', /^Перенести доступ/).press('Enter')
      check(await delayedIssue.received === 201, 'The real Worker issued a replacement')
      await checkLockedSheet(owner, recovery)
    } finally {
      delayedIssue.release()
    }
    await recovery.getByRole('alert').filter({ hasText: 'Не вдалося підтвердити створення посилання' }).waitFor()
    check(delayedIssue.statuses.length === 1 && await recovery.locator('code').count() === 0, 'Ambiguous issuance does not replay or reveal a stale link')
    check((await recoverApi(other, old)).status() === 400, 'The old link became invalid despite the lost response')
    await owner.unroute(base + '/api/profile-access')
    const replacement = await hold(owner, '/api/profile-access', { method: 'POST' })
    try {
      await role(recovery, 'button', 'Оновити посилання').click({ timeout: 65_000 })
      check(await replacement.received === 201, 'The real Worker issued a fresh link')
      await checkLockedSheet(owner, recovery)
    } finally {
      replacement.release()
    }
    const fresh = await recovery.locator('code').textContent()
    await role(recovery, 'button', 'Закрити вікно').click()
    await recovery.waitFor({ state: 'hidden' })

    const unrelatedCookies = (await other.context().storageState()).cookies
    await other.emulateMedia({ reducedMotion: 'no-preference' })
    let attempts = 0
    other.on('request', request => {
      if (request.url() === base + '/api/profile-access/redeem' && request.method() === 'POST') attempts++
    })
    const redemption = await hold(other, '/api/profile-access/redeem', { loseResponse: true })
    const preview = other.waitForResponse(base + '/api/profile-access/preview')
    try { await other.goto(fresh) } catch { throw new Error('Recovery URL did not open') }
    check((await preview).ok(), 'The fresh link previews successfully before reconciliation is intercepted')
    const confirm = role(other, 'button', 'Підтвердити перенесення')
    await confirm.waitFor()
    const sessionCheck = await hold(other, '/api/session')
    try {
      try {
        await confirm.press('Enter')
        check(await redemption.received === 200, 'The real Worker redeemed the recovery link')
        await checkLockedNavigation(other, fresh)
        await other.keyboard.press('Enter')
        check(await confirm.isDisabled(), 'Repeated Enter during redemption leaves confirmation locked')
        await other.context().addCookies(unrelatedCookies)
      } finally {
        redemption.release()
      }
      check(await sessionCheck.received === 200, 'The Worker found the unrelated session during reconciliation')
      await checkLockedNavigation(other, fresh)
    } finally {
      sessionCheck.release()
    }
    await other.getByRole('alert').filter({ hasText: 'Не вдалося підтвердити результат' }).waitFor()
    check(attempts === 1 && redemption.statuses.length === 1, 'The committed redemption response was dropped without replay')
    check(other.url() === base + '/', 'Uncertain redemption shows its outcome on the landing page and removes the fragment')
    check((await (await api(other, '/api/session')).json()).guestId === otherGuest, 'The unrelated device retained its original cookie')
    check((await api(owner, '/api/session')).status() === 401, 'The committed redemption revoked the earlier session')
    check((await recoverApi(raceA, fresh)).status() === 400, 'Lost response does not make the single-use token reusable')
    check(await role(other, 'button', 'Спробувати ще раз').count() === 0, 'Uncertain redemption is not offered for replay')
    await other.bringToFront()
    await other.mouse.move(4, (other.viewportSize()?.height ?? 600) - 4)
    await other.locator('main h1').focus()
    await other.locator('.notification').waitFor({ state: 'detached', timeout: 5000 })
    const lookup = role(other, 'button', 'Перевірити мої кімнати')
    check(await lookup.isEnabled() && await other.locator('main').getByText(/Не вдалося підтвердити результат/).isVisible(),
      'An uncertain redemption retains its explanation and a read-only check after the toast expires')
    let sessionReads = 0
    const countSessionRead = request => {
      if (request.method() === 'GET' && request.url() === base + '/api/session') sessionReads++
    }
    other.on('request', countSessionRead)
    const checkSession = await hold(other, '/api/session', { method: 'GET' })
    try {
      await lookup.press('Enter')
      check(await checkSession.received === 200, 'Check my rooms reads the current session')
      check(await lookup.isDisabled() && await lookup.getAttribute('aria-busy') === 'true',
        'The recovery action stays busy while the session response is held')
      await other.keyboard.press('Enter')
    } finally {
      checkSession.release()
    }
    await lookup.waitFor({ state: 'detached' })
    other.off('request', countSessionRead)
    check(sessionReads === 1, 'A second Enter during the check does not start another session read')
    check(redemption.statuses.length === 1 && other.url() === base + '/', 'Checking rooms does not replay redemption')

    const raceGuest = await createSession(racingIssuer)
    const raceLink = await issue(racingIssuer)
    const outcomes = await Promise.all([recoverApi(raceA, raceLink), recoverApi(raceB, raceLink)])
    check(outcomes.map((result) => result.status()).sort().join(',') === '200,400', 'Concurrent redemption produces exactly one winner')
    const winner = outcomes[0].status() === 200 ? raceA : raceB
    check((await (await api(winner, '/api/session')).json()).guestId === raceGuest && raceGuest !== firstGuest, 'The winner restores the intended identity')
    return { ambiguousRecovery: true, concurrentRedemption: true, recoveryBusyControls: true }
  } finally {
    await close()
  }
}
