// Run against a disposable migrated Worker and D1. Screenshots hide invitation credentials.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  function check(value, message) {
    if (value) return
    const error = new Error(message)
    Error.captureStackTrace(error, check)
    throw error
  }
  const role = (scope, kind, name) => scope.getByRole(kind, { name, exact: true })
  const button = (scope, name) => role(scope, 'button', name)
  const dialog = (tab, name) => role(tab, 'dialog', name)
  const text = (scope, name) => role(scope, 'textbox', name)
  const hideCredentials = `
    .invite-code code, .invite-preview code, .share-qr svg { visibility: hidden !important }
    .share-qr { position: relative }
    .share-qr::before { content: 'QR приховано'; position: absolute; inset-inline: 0; top: 5rem; text-align: center; color: #5d667a }
  `
  const fullCapture = (tab, label, width, style) => width !== 390 && width !== 1440 ? undefined :
    tab.screenshot({ path: label + '-' + width + '.png', animations: 'disabled', style })
  const close = async (tab, sheet) => {
    await tab.keyboard.press('Escape')
    await sheet.waitFor({ state: 'detached' })
  }
  async function trackToast(tab, tone) {
    await tab.bringToFront()
    await tab.mouse.move(4, (tab.viewportSize()?.height ?? 600) - 4)
    await tab.evaluate((tone) => {
      let start
      const observer = new globalThis.MutationObserver(() => {
        const node = globalThis.document.querySelector(`.notification[data-tone="${tone}"]`)
        if (node && !node.hasAttribute('data-host-moving') && !node.hasAttribute('data-leaving')) {
          start ??= globalThis.performance.now()
        } else if (start !== undefined && (!node || node.hasAttribute('data-leaving'))) {
          globalThis.toastElapsed = globalThis.performance.now() - start
          observer.disconnect()
        }
      })
      globalThis.toastElapsed = undefined
      observer.observe(globalThis.document, { childList: true, subtree: true, attributes: true,
        attributeFilter: ['data-host-moving', 'data-leaving'] })
    }, tone)
  }
  async function checkToastExpiry(tab, toast, milliseconds) {
    await toast.waitFor({ state: 'detached', timeout: 6000 })
    const elapsed = await tab.evaluate(() => globalThis.toastElapsed)
    check(elapsed >= milliseconds - 40 && elapsed < milliseconds + 440, `Expected ${milliseconds} ms, observed ${elapsed}`)
  }
  const copyWrites = (tab, target) => tab.evaluate((target) => globalThis.copyWrites[target], target)
  async function checkCopyCooldown(tab, control, target, writesBeforeCopy) {
    check(await control.isDisabled(), 'Copy confirmation disables its button')
    await control.press('Enter')
    await control.evaluate((node) => node.click())
    check(await copyWrites(tab, target) === writesBeforeCopy + 1, 'Repeated activation does not write to the clipboard')
  }
  async function holdExpenseWrite(tab, method) {
    const endpoint = base + '/api' + new globalThis.URL(tab.url()).pathname + '/expenses'
    const path = method === 'POST' ? endpoint : endpoint + '/*'
    let unblock
    let calls = 0
    const held = new Promise((resolve) => { unblock = resolve })
    const intercept = async (route) => {
      if (route.request().method() !== method) return route.fallback()
      calls++
      await held
      return route.continue()
    }
    await tab.route(path, intercept)
    return { calls: () => calls, unblock, cleanup: () => tab.unroute(path, intercept) }
  }
  async function clearPlacement(toast) {
    return toast.evaluate((node) => {
      const rect = node.getBoundingClientRect()
      const host = node.closest('dialog')
      const protectedNodes = [...(host ?? globalThis.document).querySelectorAll('button, input, a[href], .share-qr, .invite-code, .invite-preview')]
      const overlaps = (box) => rect.left < box.right - 1 && rect.right > box.left + 1 &&
        rect.top < box.bottom - 1 && rect.bottom > box.top + 1
      return rect.left >= -1 && rect.right <= globalThis.innerWidth + 1 &&
        protectedNodes.filter((control) => !node.contains(control) && !control.matches('.skip-link') &&
          (host || globalThis.innerWidth >= 768))
          .every((control) => !control.getClientRects().length || !overlaps(control.getBoundingClientRect())) &&
        (node.hasAttribute('data-constrained') || !host || !overlaps(host.getBoundingClientRect()))
    })
  }
  async function mobileOverlay(toast, atTop = true) {
    return toast.evaluate((node, atTop) => {
      const view = node.ownerDocument.defaultView
      const style = view.getComputedStyle(node)
      const box = node.getBoundingClientRect()
      const icon = node.querySelector('.notification-icon').getBoundingClientRect()
      return style.position === 'fixed' && box.height >= 64 &&
        Math.abs(box.width - view.innerWidth) < 1 &&
        (!atTop || Math.abs(box.top - view.visualViewport.offsetTop) < 1) &&
        style.borderTopLeftRadius === '0px' && style.borderTopRightRadius === '0px' &&
        style.borderBottomLeftRadius === '0px' && style.borderBottomRightRadius === '0px' &&
        style.fontSize === '15px' && style.boxShadow !== 'none' && icon.width === 36 && icon.height === 36
    }, atTop)
  }

  for (const width of [390, 1440, 320, 440]) {
    const reduced = width === 1440
    const context = await browser.newContext({ locale: 'uk-UA', viewport: { width, height: 844 }, reducedMotion: reduced ? 'reduce' : 'no-preference' })
    let warningContext
    try {
      await context.addInitScript(() => {
        globalThis.copyPolicy = { code: 'ok', link: 'ok' }
        globalThis.copyWrites = { code: 0, link: 0 }
        Object.defineProperty(globalThis.navigator, 'clipboard', {
          value: { writeText: (value) => {
            const target = value.includes('#') ? 'link' : 'code'
            globalThis.copyWrites[target]++
            const decision = globalThis.copyPolicy[target]
            if (decision === 'hold') return new Promise((resolve) => { globalThis.releaseCopy = resolve })
            return decision === 'ok' ? Promise.resolve() : Promise.reject(new Error('Denied'))
          } },
        })
      })
      let tab = await context.newPage()
      const observerErrors = []
      tab.on('pageerror', (error) => {
        if (error.message.includes('ResizeObserver')) observerErrors.push(error.message)
      })
      const name = 'Карпати · спільні витрати'
      await tab.goto(base + '/create')
      await text(tab, 'Назва кімнати').fill(name)
      await text(tab, 'Як тебе називати?').fill('Мая')
      await button(tab, 'Створити кімнату').press('Enter')
      await role(tab, 'heading', name).waitFor()
      await role(tab, 'heading', 'Поки немає витрат').waitFor()
      let toast = tab.locator('.notification')
      const noToast = async () => check(await toast.count() === 0, 'Action does not produce a global toast')
      await noToast()
      const inviteButton = button(tab, 'Запросити друзів')
      await inviteButton.click()
      const invite = dialog(tab, 'Запросити друзів')
      const qr = invite.locator('.share-qr svg')
      await qr.waitFor()
      await invite.evaluate(node => Promise.allSettled(node.getAnimations().map(animation => animation.finished)))
      await fullCapture(tab, 'invitation-before', width, hideCredentials)
      const copyCode = button(invite, 'Скопіювати код')
      const copyLink = button(invite, 'Скопіювати посилання')
      if (width < 768) {
        const [codeBox, linkBox] = await Promise.all([copyCode.boundingBox(), copyLink.boundingBox()])
        check(codeBox.x === linkBox.x && codeBox.width === linkBox.width && codeBox.y + codeBox.height < linkBox.y,
          'Mobile invitation actions use separate full-width rows')
      }
      const codeAction = invite.locator('.copy-action').filter({ has: button(tab, 'Скопіювати код') })
      const linkAction = invite.locator('.copy-action').filter({ has: button(tab, 'Скопіювати посилання') })
      // Keyboard focus can scroll the narrow sheet before the copy action runs.
      await copyCode.focus()
      const original = await copyCode.boundingBox()
      await copyCode.press('Enter')
      await codeAction.getByRole('status').filter({ hasText: 'Код скопійовано.' }).waitFor({ state: 'attached' })
      check(await copyCode.evaluate((node) => node === globalThis.document.activeElement), 'Initial code confirmation keeps focus')
      await checkCopyCooldown(tab, copyCode, 'code', 0)
      check(await copyLink.isEnabled(), 'The link button stays available during code confirmation')
      check(await copyCode.getAttribute('data-copied') !== null, 'Confirmed code copy changes the button')
      check(JSON.stringify(original) === JSON.stringify(await copyCode.boundingBox()), 'Copy success preserves button geometry')
      check(await copyCode.evaluate((node) => node === globalThis.document.activeElement), 'Repeated activation keeps focus on the code button')
      await noToast()
      await fullCapture(tab, 'invitation-copied', width, hideCredentials)
      await codeAction.locator('.copy-action-confirmation').waitFor({ state: 'detached', timeout: 3000 })
      check(await copyCode.isEnabled(), 'Code copy is available again after confirmation')
      await tab.evaluate(() => { globalThis.copyPolicy = { code: 'fail', link: 'fail' } })
      await copyCode.press('Enter')
      await codeAction.locator('.copy-action-error').waitFor()
      await copyLink.press('Enter')
      await linkAction.locator('.copy-action-error').waitFor()
      await tab.waitForTimeout(1100)
      await copyLink.press('Enter')
      check(await linkAction.locator('.copy-action-error').count() === 1, 'Repeated link failures keep one error')
      await tab.evaluate(() => { globalThis.copyPolicy.code = 'ok' })
      await copyCode.press('Enter')
      await codeAction.locator('.copy-action-error').waitFor({ state: 'detached' })
      check(await linkAction.locator('.copy-action-error').count() === 1, 'Code success does not clear link failure')
      await fullCapture(tab, 'invitation-copy-error', width, hideCredentials)
      await tab.evaluate(() => { globalThis.copyPolicy.link = 'ok' })
      const linkWrites = await copyWrites(tab, 'link')
      await copyLink.press('Enter')
      await linkAction.getByRole('status').filter({ hasText: 'Посилання скопійовано.' }).waitFor({ state: 'attached' })
      await checkCopyCooldown(tab, copyLink, 'link', linkWrites)
      await linkAction.locator('.copy-action-error').waitFor({ state: 'detached' })
      await linkAction.locator('.copy-action-confirmation').waitFor({ state: 'detached', timeout: 3000 })
      check(await copyLink.isEnabled(), 'Invitation link copy is available again after confirmation')
      await tab.evaluate(() => { globalThis.copyPolicy.link = 'hold' })
      await copyLink.press('Enter')
      await tab.keyboard.press('Escape')
      await tab.evaluate(() => globalThis.releaseCopy())
      await invite.waitFor({ state: 'detached' })
      await inviteButton.click()
      await invite.waitFor()
      check(await invite.locator('[data-copied], .copy-action-error').count() === 0, 'Late copy is ignored on close and reopening')
      await close(tab, invite)
      await noToast()
      if (width === 320) {
        await inviteButton.click()
        await invite.locator('.share-qr svg').waitFor()
        await copyLink.press('Enter')
        await tab.evaluate(() => {
          globalThis.history.pushState(null, '', '/')
          globalThis.dispatchEvent(new globalThis.PopStateEvent('popstate'))
        })
        await invite.waitFor({ state: 'detached' })
        await tab.goBack()
        await role(tab, 'heading', name).waitFor()
        await tab.evaluate(() => globalThis.releaseCopy())
        await inviteButton.click()
        await invite.waitFor()
        check(await invite.locator('[data-copied], .copy-action-error').count() === 0, 'Route return cannot revive clipboard feedback')
        await close(tab, invite)
      }

      await tab.getByRole('button',{name:/^Люди,/}).click()
      const add = dialog(tab, 'Люди')
      await add.getByRole('button', { name: 'Додати людину', exact: true, disabled: false }).press('Enter')
      let additions = 0
      tab.on('request', (request) => {
        if (request.method() === 'POST' && new globalThis.URL(request.url()).pathname.endsWith('/participants')) additions++
      })
      await text(add, 'Ім’я або нікнейм').fill('Оля')
      await button(add, 'Додати').press('Enter')
      await add.getByRole('status').filter({ hasText: 'Людину додано.' }).waitFor({ state: 'attached' })
      check(await button(add, 'Додано').isDisabled(), 'Confirmed button temporarily blocks a repeat')
      await text(add, 'Ім’я або нікнейм').fill('Друге ім’я')
      await add.locator('form').evaluate((form) => form.requestSubmit())
      await noToast()
      await fullCapture(tab, 'add-person-local', width)
      await button(add, 'Додати').waitFor()
      check(additions === 1 && await button(add, 'Додати').isEnabled(), 'Even form submission cannot bypass the cooldown')
      await close(tab, add)
      await noToast()

      async function save(description, inspectClose) {
        await button(tab, 'Додати витрату').press('Enter')
        const sheet = dialog(tab, 'Додати витрату')
        await text(sheet, 'Назва витрати').fill(description)
        await text(sheet, 'Сума').fill('110')
        if (!reduced && inspectClose) {
          await sheet.evaluate((node) => {
            const view = node.ownerDocument.defaultView
            const audit = { closing: false, earlyToast: false }
            view.closeAudit = audit
            const observer = new view.MutationObserver(() => {
              audit.closing ||= node.classList.contains('closing')
              audit.earlyToast ||= node.open && Boolean(node.ownerDocument.querySelector('.notification'))
            })
            observer.observe(node, { attributes: true })
            observer.observe(node.ownerDocument.documentElement, { childList: true, subtree: true })
            node.addEventListener('close', () => observer.disconnect(), { once: true })
          })
        }
        const submit = button(sheet, 'Зберегти витрату')
        const held = width === 390 && inspectClose ? await holdExpenseWrite(tab, 'POST') : undefined
        const idleStyle = held ? await submit.evaluate((node) => {
          const { backgroundColor, borderTopStyle } = node.ownerDocument.defaultView.getComputedStyle(node)
          return { backgroundColor, borderTopStyle, width: node.offsetWidth, height: node.offsetHeight }
        }) : undefined
        try {
          await submit.press('Enter')
          if (held) {
            await submit.and(sheet.locator('[aria-busy="true"]:disabled')).waitFor()
            const pendingStyle = await submit.evaluate((node) => {
              const view = node.ownerDocument.defaultView
              const buttonStyle = view.getComputedStyle(node)
              const spinner = view.getComputedStyle(node, '::after')
              return {
                color: buttonStyle.color, backgroundColor: buttonStyle.backgroundColor, borderTopStyle: buttonStyle.borderTopStyle,
                width: node.offsetWidth, height: node.offsetHeight, animation: spinner.animationName, position: spinner.position,
                margins: [spinner.marginLeft, spinner.marginRight, spinner.marginTop, spinner.marginBottom].map(parseFloat),
              }
            })
            const { color, animation, position, margins, ...appearance } = pendingStyle
            check(color === 'rgba(0, 0, 0, 0)' && animation === 'action-spin' && position === 'absolute' &&
              Math.abs(margins[0] - margins[1]) < 1 && Math.abs(margins[2] - margins[3]) < 1 &&
              Object.entries(idleStyle).every(([key, value]) => appearance[key] === value),
            'Only the centered spinner replaces the pending button label: ' + JSON.stringify({ idleStyle, pendingStyle }))
            await sheet.locator('form').evaluate((node) => node.requestSubmit())
            check(await sheet.getByText('Зачекай…', { exact: true }).count() === 0, 'Expense save has no interim message')
            await fullCapture(tab, 'expense-save-pending', width)
          }
        } finally {
          held?.unblock()
        }
        await sheet.waitFor({ state: 'detached' })
        if (held) {
          await held.cleanup()
          check(held.calls() === 1, 'Resubmitting while an expense save is pending cannot make a second request')
        }
        if (!reduced && inspectClose) {
          const audit = await tab.evaluate(() => globalThis.closeAudit)
          check(audit.closing && !audit.earlyToast, 'Animated close starts before any toast')
        }
      }
      const mainTop = await tab.locator('#main').evaluate((node) => node.getBoundingClientRect().top)
      // Keep the first toast available for placement inspection across dialog
      // transitions and screenshots. Other notifications use their real timers.
      await tab.evaluate(() => {
        const schedule = globalThis.setTimeout
        globalThis.restoreToastTimer = () => { globalThis.setTimeout = schedule }
        globalThis.setTimeout = (handler, delay, ...args) => schedule(handler,
          delay <= 1500 && globalThis.document.querySelector('.notification[data-tone="success"]:not([data-leaving])')
            ? 10_000 : delay, ...args)
      })
      await save('Продукти для компанії', true)
      await toast.filter({ hasText: 'Витрату збережено.' }).waitFor()
      await fullCapture(tab, 'global-page', width)
      await tab.waitForFunction(() => globalThis.document.querySelector('.notification')?.getAnimations().every((entry) => entry.playState !== 'running'))
      const placement = await toast.boundingBox()
      check(Math.abs(mainTop - await tab.locator('#main').evaluate((node) => node.getBoundingClientRect().top)) < 1,
        'Brief viewport toast does not shift the room')
      check(await toast.count() === 1 && await clearPlacement(toast),
        'One unblocked page toast at ' + width + ': ' + JSON.stringify(placement))
      check(width === 1440 ? placement.x > 940 && placement.y >= 0 && placement.y + placement.height <= 844 :
        placement.y < 12 && placement.x < 4 && placement.width >= width - 12,
        'Responsive viewport-edge position at ' + width + ': ' + JSON.stringify(placement))
      const toastClose = button(tab, 'Закрити сповіщення')
      await toastClose.focus()
      check(await toastClose.evaluate((node) => {
        const style = node.ownerDocument.defaultView.getComputedStyle(node)
        const rect = node.getBoundingClientRect()
        return style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.outlineStyle !== 'none' &&
          rect.width >= 44 && rect.height >= 44
      }), 'The toast close icon has a transparent background, visible focus and a 44 px target')
      await tab.getByRole('button', { name: /^Люди,/ }).focus()
      if (width < 768) check(await mobileOverlay(toast), 'Success uses full-width mobile overlay styling')
      if (width === 440) {
        const dismiss = button(tab, 'Закрити сповіщення')
        check(await dismiss.evaluate((node) => {
          const rect = node.getBoundingClientRect()
          return rect.width >= 44 && rect.height >= 44 &&
            node.contains(node.ownerDocument.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
        }), 'The overlay close control has a reachable 44 px target')
      }
      const people = tab.getByRole('button', { name: /^Люди,/ })
      await people.press('Enter')
      const roster = dialog(tab, 'Люди')
      await roster.locator('.notification').waitFor()
      await tab.waitForFunction(() => globalThis.document.querySelector('.notification')?.getAnimations().every((entry) => entry.playState !== 'running'))
      check(await clearPlacement(toast) && await roster.locator('[data-notification-polite]').textContent() === '',
        'Modal hosts the toast without visual obstruction or a repeat announcement')
      await fullCapture(tab, 'global-open-modal', width)
      await close(tab, roster)

      await button(tab, 'Додати витрату').press('Enter')
      const full = dialog(tab, 'Додати витрату')
      const field = text(full, 'Назва витрати')
      await field.focus()
      await tab.setViewportSize(width < 500 ? { width: 390, height: 430 } : { width: 900, height: 370 })
      await tab.evaluate(() => { globalThis.document.documentElement.style.fontSize = '200%' })
      await full.locator('.notification[data-constrained]').waitFor()
      check(await field.evaluate((node) => node === globalThis.document.activeElement), 'Short viewport preserves the editing focus')
      const dismiss = button(full, 'Закрити сповіщення')
      await dismiss.focus()
      await dismiss.scrollIntoViewIfNeeded()
      check(await clearPlacement(toast), 'Constrained toast leaves controls uncovered')
      await fullCapture(tab, 'global-constrained', width)
      await dismiss.press('Enter')
      await toast.waitFor({ state: 'detached' })
      await tab.evaluate(() => globalThis.restoreToastTimer())
      check(await full.isVisible(), 'Dismissing the notice keeps the sheet open')
      await close(tab, full)
      await tab.evaluate(() => { globalThis.document.documentElement.style.fontSize = '' })
      await tab.setViewportSize({ width, height: 844 })

      await button(tab, 'Редагувати витрату: Продукти для компанії').press('Enter')
      const editor = dialog(tab, 'Редагувати витрату')
      const saveEdit = button(editor, 'Зберегти зміни')
      const deleteExpense = button(editor, 'Видалити витрату')
      await saveEdit.waitFor()
      const [saveBox, deleteBox] = await Promise.all([saveEdit.boundingBox(), deleteExpense.boundingBox()])
      check(Math.abs(saveBox.x - deleteBox.x) < 1 && Math.abs(saveBox.width - deleteBox.width) < 1 &&
        await saveEdit.locator('svg').count() === 0, 'Save spans the editor without an icon at ' + width)
      check(await deleteExpense.evaluate((node) => {
        const style = node.ownerDocument.defaultView.getComputedStyle(node)
        return style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.borderTopColor === style.color
      }), 'Delete uses a distinct outlined danger appearance at ' + width)
      await fullCapture(tab, 'expense-editor-actions', width)
      await editor.evaluate((node) => {
        const view = node.ownerDocument.defaultView
        view.deletedMessageFlashed = false
        const observer = new view.MutationObserver(() => {
          view.deletedMessageFlashed ||= node.open && node.textContent.includes('Цю витрату вже видалено.')
        })
        observer.observe(node, { childList: true, subtree: true, characterData: true })
        node.addEventListener('close', () => observer.disconnect(), { once: true })
      })
      await deleteExpense.press('Enter')
      const confirmation = dialog(tab, 'Видалити витрату?')
      const confirm = button(confirmation, 'Підтвердити видалення')
      const heldDelete = width === 1440 ? await holdExpenseWrite(tab, 'DELETE') : undefined
      if (heldDelete) await trackToast(tab, 'success')
      try {
        await confirm.press('Enter')
        if (heldDelete) {
          await confirm.and(confirmation.locator('[aria-busy="true"]:disabled')).waitFor()
          await confirm.evaluate((node) => node.click())
          check(await confirmation.getByText('Видаляємо витрату…', { exact: true }).count() === 0,
            'Expense deletion has no interim message')
          await fullCapture(tab, 'expense-delete-pending', width)
        }
      } finally {
        heldDelete?.unblock()
      }
      await confirmation.waitFor({ state: 'hidden' })
      await editor.waitFor({ state: 'hidden' })
      if (heldDelete) {
        await heldDelete.cleanup()
        check(heldDelete.calls() === 1, 'Repeated confirmation cannot submit a second delete')
      }
      check(!await tab.evaluate(() => globalThis.deletedMessageFlashed), 'A confirmed delete never flashes the stale editor message')
      await toast.filter({ hasText: 'Витрату видалено.' }).waitFor()
      check(await toast.evaluate((node) => !node.closest('dialog')), 'Nested deletion announces only after both sheets close')
      if (heldDelete) await checkToastExpiry(tab, toast, 1500)
      else if (width === 390) {
        await tab.setViewportSize({ width: 320, height: 360 })
        await tab.evaluate(() => { globalThis.document.documentElement.style.fontSize = '200%' })
        const covered = button(tab, 'Доступ до профілю')
        const dismiss = button(tab, 'Закрити сповіщення')
        await tab.waitForFunction(() => !globalThis.document.querySelector('.notification')?.getAnimations().some((item) => item.playState === 'running'))
        await covered.evaluate((node) => {
          node.ownerDocument.defaultView.scrollTo(0, 0)
          node.focus({ preventScroll: true })
        })
        check(await dismiss.evaluate((node) => node === node.ownerDocument.activeElement), 'A covered header action redirects focus to dismissal')
        await covered.evaluate((node) => node.click())
        check(await tab.locator('dialog[open]').count() === 0, 'A covered action cannot be activated by a synthesized keyboard click')
        await tab.keyboard.press('Escape')
        check(await toast.getAttribute('data-leaving') !== null &&
          await toast.evaluate((node) => node.ownerDocument.defaultView.getComputedStyle(node).animationDuration === '0.225s'),
          'Keyboard dismissal uses the normal mobile exit')
        await toast.waitFor({ state: 'detached' })
        check(await covered.evaluate((node) => node === node.ownerDocument.activeElement), 'Dismissal restores the covered control after the overlay clears')
        await tab.evaluate(() => { globalThis.document.documentElement.style.fontSize = '' })
        await tab.setViewportSize({ width, height: 844 })
      } else {
        await button(tab, 'Закрити сповіщення').press('Enter')
        await toast.waitFor({ state: 'detached' })
      }

      await button(tab, 'Видалити кімнату').press('Enter')
      const deletion = dialog(tab, 'Видалити кімнату?')
      await button(deletion, 'Скасувати').waitFor()
      await noToast()
      await fullCapture(tab, 'room-delete-confirmation', width)
      await button(deletion, 'Скасувати').click()
      await deletion.waitFor({ state: 'detached' })
      await noToast()

      if (width === 440) {
        await button(tab, 'Доступ до профілю').click()
        const access = dialog(tab, 'Доступ до профілю')
        await access.getByRole('button', { name: /^Підключити пристрій/ }).click()
        const connect = dialog(tab, 'Підключення пристрою')
        const connectHref = await connect.locator('.invite-preview code').textContent()
        const copyConnect = button(connect, 'Скопіювати посилання')
        await tab.evaluate(() => { globalThis.copyPolicy.link = 'ok' })
        const connectWrites = await copyWrites(tab, 'link')
        await copyConnect.press('Enter')
        await connect.locator('.copy-action-confirmation').waitFor()
        await checkCopyCooldown(tab, copyConnect, 'link', connectWrites)
        const connectedContext = await browser.newContext({ locale: 'uk-UA', viewport: { width: 440, height: 844 } })
        try {
          const connected = await connectedContext.newPage()
          await connected.goto(connectHref)
          await trackToast(tab, 'info')
          await button(connected, 'Підтвердити підключення').click()
          await tab.bringToFront()
          const info = connect.locator('.notification[data-tone="info"]')
          await info.waitFor()
          await tab.waitForFunction(() => globalThis.document.querySelector('.notification')?.getAnimations().every((entry) => entry.playState !== 'running'))
          check(await mobileOverlay(info, false) && await clearPlacement(info), 'Information uses the same overlay with the native dialog open')
          await tab.screenshot({ path: 'global-info-440.png', animations: 'disabled', style: hideCredentials })
          await checkToastExpiry(tab, info, 2000)
          await close(tab, connect)
        } finally { await connectedContext.close() }
        await button(tab, 'Доступ до профілю').click()
        await dialog(tab, 'Доступ до профілю').getByRole('button', { name: /^Перенести доступ/ }).click()
        const privateLink = dialog(tab, 'Перенесення доступу')
        const href = await privateLink.locator('.invite-preview code').textContent()
        const receivingContext = await browser.newContext({ locale: 'uk-UA', viewport: { width: 440, height: 844 } })
        try {
          const receiver = await receivingContext.newPage()
          await receiver.goto(href)
          await trackToast(tab, 'error')
          await button(receiver, 'Підтвердити перенесення').click()
          await tab.bringToFront()
          await receiver.locator('.notification').filter({ hasText: 'Доступ відновлено' }).waitFor()
          await toast.filter({ hasText: 'Доступ на цьому пристрої завершено.' }).waitFor()
          await tab.waitForFunction(() => globalThis.document.querySelector('.notification')?.getAnimations().every((entry) => entry.playState !== 'running'))
          check(await mobileOverlay(toast), 'Error uses the same fixed overlay')
          check(await toast.locator('p').evaluate((node) => node.offsetHeight > 1.5 *
            Number.parseFloat(node.ownerDocument.defaultView.getComputedStyle(node).lineHeight)), 'Long session-loss copy wraps')
          await tab.screenshot({ path: 'global-long-440.png', animations: 'disabled' })
          await checkToastExpiry(tab, toast, 2000)
          check(await button(tab, 'Перевірити мої кімнати').isEnabled(), 'Source session loss keeps a landing recovery action after expiry')
        } finally { await receivingContext.close() }
      }

      // Confirmed write followed by a failed read. Use a fresh room to keep the
      // original room fixture available for the screenshot and independent checks.
      if (width === 320) {
        await button(tab, 'Доступ до профілю').click()
        const methods = dialog(tab, 'Доступ до профілю')
        const transferMethod = methods.getByRole('button', { name: /^Перенести доступ/ })
        await transferMethod.click()
        const privateLink = dialog(tab, 'Перенесення доступу')
        await privateLink.locator('.share-qr svg').waitFor()
        await tab.evaluate(() => { globalThis.copyPolicy.link = 'fail' })
        await button(privateLink, 'Скопіювати посилання').press('Enter')
        await privateLink.locator('.copy-action-error').waitFor()
        await noToast()
        await button(privateLink, 'До способів доступу').click()
        await privateLink.waitFor({ state: 'detached' })
        await transferMethod.click()
        await privateLink.locator('.share-qr svg').waitFor()
        check(await privateLink.locator('.copy-action-error').count() === 0, 'Private copy failure is tied to its view')
        const copyTransfer = button(privateLink, 'Скопіювати посилання')
        await tab.evaluate(() => { globalThis.copyPolicy.link = 'ok' })
        const transferWrites = await copyWrites(tab, 'link')
        await copyTransfer.press('Enter')
        await privateLink.locator('.copy-action-confirmation').waitFor()
        await checkCopyCooldown(tab, copyTransfer, 'link', transferWrites)
        await privateLink.locator('.copy-action-confirmation').waitFor({ state: 'detached', timeout: 3000 })
        check(await copyTransfer.isEnabled(), 'Private link copy is available again after confirmation')
        await tab.evaluate(() => { globalThis.copyPolicy.link = 'hold' })
        await copyTransfer.press('Enter')
        await tab.clock.install()
        await tab.clock.fastForward(61_000)
        await privateLink.locator('.share-qr svg').waitFor({ state: 'detached' })
        await tab.evaluate(() => globalThis.releaseCopy())
        check(await privateLink.locator('[data-copied], .copy-action-error').count() === 0, 'Expired private credential ignores pending copy')
        await close(tab, privateLink)
        warningContext = await browser.newContext({ locale: 'uk-UA', viewport: { width, height: 844 } })
        // Exercise manual retry without a live refresh temporarily disabling its button.
        await warningContext.routeWebSocket('**/live', () => {})
        tab = await warningContext.newPage()
        toast = tab.locator('.notification')
        await tab.goto(base + '/create')
        await text(tab, 'Назва кімнати').fill('Перевірка оновлення витрат')
        await text(tab, 'Як тебе називати?').fill('Мая')
        await button(tab, 'Створити кімнату').press('Enter')
        await role(tab, 'heading', 'Перевірка оновлення витрат').waitFor()
        const expenses = base + '/api' + new globalThis.URL(tab.url()).pathname + '/expenses'
        let committed = false
        const expenseReadsAndWrites = (url) => url.href === expenses || url.href.startsWith(expenses + '?include=active')
        await tab.route(expenseReadsAndWrites, async (route) => {
          if (route.request().method() === 'POST') {
            const response = await route.fetch()
            committed = response.ok()
            const body = await response.json()
            // Simulate an existing Worker response that requires an authoritative read after success.
            return route.fulfill({ response, json: { expense: body.expense } })
          }
          if (committed) return route.fulfill({ status: 503, body: '{}' })
          return route.continue()
        })
        await trackToast(tab, 'warning')
        await save('Кава', false)
        await toast.filter({ hasText: 'Витрату збережено, але список не оновився.' }).waitFor()
        await tab.waitForFunction(() => globalThis.document.querySelector('.notification')?.getAnimations().every((entry) => entry.playState !== 'running'))
        check(await mobileOverlay(toast), 'Warning uses the same fixed overlay')
        const retry = button(tab, 'Оновити дані кімнати')
        check(await toast.count() === 1 && await retry.isEnabled() &&
          await button(tab, 'Спробувати ще раз').count() === 0 &&
          await tab.getByText('Зміну збережено. Онови дані кімнати', { exact: false }).count() === 0,
        'One confirmed warning and a single retry without duplicated guidance')
        await tab.screenshot({ path: 'global-warning-320.png', animations: 'disabled' })
        await checkToastExpiry(tab, toast, 2000)
        check(await retry.isEnabled() && await tab.locator('main').getByText('Витрату збережено, але список не оновився.').isVisible(),
          'Confirmed refresh failure keeps its explanation and retry after timeout')
        await tab.unroute(expenseReadsAndWrites)
        await retry.press('Enter')
        await toast.waitFor({ state: 'detached' })
        await retry.waitFor({ state: 'detached' })
        const { expenses: rows } = await (await tab.request.get(expenses, { headers: { 'X-SplitParty-Finance': 'expense-allocation-v4' } })).json()
        check(rows.filter(({ description }) => description === 'Кава').length === 1, 'One write persisted')
      }
      check(observerErrors.length === 0, 'Resize and constrained fallback have no observer loop')
    } finally {
      await Promise.all([context.close(), warningContext?.close()])
    }
  }
  return 'PASS: all four durations, durable recovery, covered-control keyboard dismissal, copy, dialog handoff, and edge/constrained placement'
}
