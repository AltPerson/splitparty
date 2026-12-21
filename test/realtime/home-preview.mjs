// A real preview can have returned 200 while the browser is still waiting for its JSON.
import assert from 'node:assert/strict'
import console from 'node:console'
import { runBrowser } from './browser-runner.mjs'
import { financeHeaders } from './runtime.mjs'

const preview = '/api/invitations/preview'
const join = '/api/invitations/join'

async function checkLeave(browser, runtime, order) {
  const { origin, db, requests } = runtime
  const guest = await browser.newContext({ locale: 'uk-UA' })
  const host = await browser.newContext()
  const other = await browser.newContext()
  const previewBody = Promise.withResolvers()
  const receipt = Promise.withResolvers()
  async function post(actor, path, data, headers) {
    const response = await actor.request.post(origin + path, {
      data, headers: { Origin: origin, ...financeHeaders('POST', path), ...headers },
    })
    assert.ok(response.ok(), path + ' ' + response.status())
    return response.json()
  }

  try {
    await post(guest, '/api/session')
    const { guestId } = await post(host, '/api/session')
    await post(other, '/api/session')
    const first = await post(host, '/api/rooms', { name: 'Подорож', displayName: 'Іра' })
    const second = await post(other, '/api/rooms', { name: 'Вечір', displayName: 'Лев' })
    const { participantId } = await post(guest, join, { code: first.joinCode, displayName: 'Ніна' })
    const path = '/api/rooms/' + first.room.id
    const unfinished = order !== 'settled'
    if (unfinished) {
      const { room } = await (await host.request.get(origin + path)).json()
      await post(host, path + '/expenses', {
        description: 'Таксі', amount: 120, payerId: room.participantId, consumerIds: [participantId],
      }, { 'X-Expected-Guest-Id': guestId, 'X-Membership-Version': String(room.membershipVersion), 'X-Roster-Version': String(room.rosterVersion) })
    }

    const page = await guest.newPage()
    page.setDefaultTimeout(10000)
    const dialog = name => page.getByRole('dialog', { name, exact: true })
    async function hold(path, body, button) {
      runtime.holdNextBody({ method: 'POST', path, status: 200 }, body.promise)
      const pending = page.waitForResponse(origin + path)
      await button.click()
      const response = await pending
      assert.equal(response.status(), 200)
      return response
    }

    await page.goto(origin)
    const leave = page.getByRole('button', { name: 'Вийти', exact: true })
    await leave.waitFor()
    const start = requests.length
    const withPreview = order !== 'control'
    let previewSettled
    if (withPreview) {
      const matches = request => request.url() === origin + preview
      previewSettled = Promise.race([
        page.waitForEvent('requestfinished', matches),
        page.waitForEvent('requestfailed', matches),
      ])
      await page.getByLabel('Є код кімнати?').fill(second.joinCode)
      await hold(preview, previewBody, page.getByRole('button', { name: 'Приєднатися до кімнати' }))
    }
    await leave.click()
    const prompt = dialog('Вийти з кімнати?')
    if (unfinished) await prompt.getByText('Є витрати з твоєю участю, які ще не порахували.').waitFor()
    const membership = path + '/membership'
    const saved = await hold(membership, receipt, prompt.getByRole('button', { name: 'Вийти', exact: true }))
    async function releasePreview() {
      previewBody.resolve()
      const request = await previewSettled
      assert.ok(request.failure(), 'The Leave dialog must retire the old preview')
    }
    if (order === 'preview-first' || order === 'settled') await releasePreview()
    const updated = page.waitForResponse(origin + '/api/rooms')
    receipt.resolve()
    assert.equal(await saved.finished(), null)
    const list = await updated
    assert.ok(list.ok())
    assert.deepEqual((await list.json()).rooms, [])
    const history = dialog('Мої розрахунки')
    if (unfinished) await history.waitFor()
    if (order === 'receipt-first') await releasePreview()
    const posts = requests.slice(start).filter(r => r.method === 'POST').map(r => r.path)
    assert.deepEqual(posts, withPreview ? [preview, membership] : [membership])
    assert.equal(await db.prepare('SELECT membership_state FROM participants WHERE id=?').bind(participantId).first('membership_state'), 'left')
    assert.equal(await db.prepare('SELECT count(*) FROM participants WHERE room_id=?').bind(second.room.id).first('count(*)'), 1)
    assert.equal(page.url(), origin + '/' + (unfinished ? '#calculations-' + first.room.id : ''))
    if (unfinished) {
      assert.equal(await page.locator('dialog[open]').count(), 1)
      assert.ok(await history.evaluate(node => node.contains(node.ownerDocument.activeElement)))
    } else {
      await prompt.waitFor({ state: 'hidden' })
      assert.equal(await page.locator('dialog[open]').count(), 0)
      await page.getByRole('link', { name: 'Увійти до кімнати: Подорож' }).waitFor({ state: 'detached' })
      assert.equal(await page.getByLabel('Є код кімнати?').inputValue(), second.joinCode)
      assert.ok(await page.getByRole('button', { name: 'Приєднатися до кімнати' }).isEnabled())
    }
    console.log('PASS leave', order)
  } finally {
    previewBody.resolve()
    receipt.resolve()
    await Promise.all([guest.close(), host.close(), other.close()])
  }
}

await runBrowser(checkLeave, { fixtures: ['control', 'preview-first', 'receipt-first', 'settled'] })
