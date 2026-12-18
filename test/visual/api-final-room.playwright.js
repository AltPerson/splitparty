// Run against a local Worker with a clean D1. Uses three daily room creations.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner
async (page, financeHeaders) => {
  const origin = new globalThis.URL(page.url()).origin
  if (new globalThis.URL(origin).hostname !== '127.0.0.1') throw new Error('Local Worker required')
  const browser = page.context().browser()
  const contexts = []
  const assert = (condition, reason) => { if (!condition) throw new Error(reason) }
  async function request(ctx, path, method = 'GET', data, status = 200, headers = {}) {
    const response = await ctx.request.fetch(origin + path, {method, data, headers: { ...await financeHeaders(ctx, origin, path, method), ...headers }})
    const body = await response.json()
    assert([status].flat().includes(response.status()), method+' '+path+' '+response.status()+' '+JSON.stringify(body))
    return body
  }
  async function guest() {
    const ctx = await browser.newContext()
    contexts.push(ctx)
    await request(ctx,'/api/session','POST',undefined,201)
    return ctx
  }
  async function checkProfileDismissal(tab, endpoint) {
    await tab.getByRole('button', { name: /^Люди,/ }).click()
    const invite = tab.getByRole('button', { name: 'Запросити · Гість 6', exact: true })
    const sheet = tab.getByRole('dialog', { name: 'Одноразове запрошення' })
    const create = sheet.getByRole('button', { name: 'Створити посилання' })
    const feedback = sheet.locator('.invite-preview, .share-qr, .field-error')
    let writes = 0
    const countWrite = request => {
      if (request.url() === endpoint && request.method() === 'POST') writes++
    }

    async function deliverAfterClose({ status, reopen }) {
      const release = Promise.withResolvers()
      await tab.route(endpoint, async route => {
        await release.promise
        if (status === 201) return route.continue()
        await route.fulfill({ status, json: { error: { code: 'profile_invite_unavailable' } } })
      }, { times: 1 })
      try {
        await Promise.all([tab.waitForRequest(endpoint), create.click()])
        // Escape is locked while issuing. Native close exercises the late result independently.
        await sheet.evaluate(dialog => dialog.close())
        await sheet.waitFor({ state: 'detached' })
        if (reopen) {
          await invite.click()
          await create.waitFor()
        }
        const delivered = tab.waitForResponse(endpoint)
        release.resolve()
        const response = await delivered
        assert(response.status() === status, 'Unexpected profile invitation response')
        await response.json()
        await tab.evaluate(() => new Promise(resolve =>
          globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve))))
      } finally {
        release.resolve()
      }
    }

    tab.on('request', countWrite)
    try {
      await invite.click()
      await create.focus()
      await create.evaluate(button => {
        button.addEventListener('keydown', event => {
          if (event.key === 'Enter') globalThis.enterDuringClose = Boolean(button.closest('dialog.closing'))
        })
      })
      await tab.keyboard.press('Escape')
      await tab.keyboard.press('Enter')
      await sheet.waitFor({ state: 'hidden' })
      assert(await tab.evaluate(() => globalThis.enterDuringClose), 'Enter must reach Create link during the closing animation')
      assert(writes === 0, 'Enter during animated dismissal must not issue a profile invitation')

      await invite.click()
      await create.waitFor()
      assert(await create.isEnabled() && writes === 0 && await feedback.count() === 0,
        'Reopening starts without credentials or an error')

      await deliverAfterClose({ status: 201, reopen: true })
      assert(writes === 1 && await feedback.count() === 0 && await create.isEnabled(),
        'Late success cannot replace a newer dialog with the old credential')
      await deliverAfterClose({ status: 409, reopen: true })
      assert(writes === 2 && await feedback.count() === 0 && await create.isEnabled(),
        'Late refusal cannot show an error in a newer dialog')
      await deliverAfterClose({ status: 409, reopen: false })
      assert(writes === 3 && await sheet.count() === 0, 'Late refusal cannot reopen a closed dialog')
      await tab.keyboard.press('Escape')
      await invite.waitFor({ state: 'hidden' })
    } finally {
      tab.off('request', countWrite)
    }
  }
  const create = (ctx,name) => request(ctx,'/api/rooms','POST',{name,displayName:'Власник'},201)
  try {
    const [owner,member,competitor] = await Promise.all([guest(),guest(),guest()])
    const {room,invitationUrl} = await create(owner,'Пізній вхід')
    const root = '/api/rooms/'+room.id
    const token = new globalThis.URL(invitationUrl).hash.slice(1)
    const issue = async id => (await request(owner,root+'/profile-invitation','POST',{participantId:id},201)).invitationUrl
    const max = await request(owner,root+'/participants','POST',{displayName:'Макс'},201)
    const extra = await request(owner,root+'/participants','POST',{displayName:'Іра'},201)
    for(let i=3;i<15;i++) await request(owner,root+'/participants','POST',{displayName:'Гість '+i},201)
    const before = await request(owner,root)
    const expense = {description:'Вечеря',payerId:room.participantId,consumerIds:[room.participantId,max.id],amount:10000}
    const headers = { 'X-Membership-Version':String(before.room.membershipVersion),'X-Roster-Version':String(before.room.rosterVersion) }
    const {expense:saved} = await request(owner,root+'/expenses','POST',expense,201,headers)
    const final = {confirmed:true,selection:[{expenseId:saved.id,expectedRevision:saved.revision}]}
    const {round} = await request(owner,root+'/settlements','POST',final,201,headers)
    const audit = () => request(owner,root+'/settlements/'+round.id)
    const sealed = await audit()
    const ownCalc = await request(owner,root+'/calculations')
    assert((await request(member,'/api/invitations/preview','POST',{token,versioned:true},409)).error.code==='profile_invitation_required','Missing private admission refusal')
    const outsider = await guest()
    assert((await request(outsider,'/api/invitations/join','POST',{token,displayName:'Новий'},409)).error.code==='profile_creation_finalized','Join must reject new profiles')
    assert((await request(owner,root+'/participants','POST',{displayName:'Новий'},409)).error.code==='profile_creation_finalized','Inline/free profile creation must be sealed')
    const tab = await member.newPage()
    await tab.setViewportSize({width:320,height:720})
    await tab.goto(await issue(max.id))
    const invitation = tab.getByRole('dialog',{name:'Приєднатися до кімнати'})
    await invitation.getByText('Пораховано',{exact:true}).waitFor()
    assert(await tab.getByRole('radio').count()===0,'Guest may not select a different profile')
    await tab.getByRole('region',{name:'Уже в кімнаті · 1'}).getByText('Власник',{exact:true}).waitFor()
    assert(await tab.getByText('Іра',{exact:true}).count()===0,'Other free profiles must not be shown')
    const claim = invitation.getByRole('button',{name:'Приєднатися як Макс',exact:true})
    // Simulate a mixed room, then a rolled-back Worker with no display status.
    for (const finalized of [false, undefined]) {
      await tab.route(origin+'/api/invitations/preview', async route => {
        const response = await route.fetch()
        await route.fulfill({ response, json:{ ...await response.json(), finalized } })
      }, { times:1 })
      await tab.reload()
      await claim.waitFor()
      if (finalized === false) await invitation.getByText('Відкрита',{exact:true}).waitFor()
      else assert(!await invitation.locator('.room-badge').count(),'An unknown status must not imply settlement or an open room')
    }
    await claim.click()
    await tab.waitForURL(origin+'/rooms/'+room.id)
    await tab.getByRole('button',{name:'Мої розрахунки'}).click()
    await tab.getByRole('dialog',{name:'Мої розрахунки'}).getByText('Власник',{exact:false}).first().waitFor()
    await tab.keyboard.press('Escape')
    const after = await request(member,root)
    assert(after.room.participantId===max.id && after.participants.length===15 && after.room.createdAt===before.room.createdAt,'Claim changed identity, count or lifetime')
    assert((await request(member,root+'/calculations')).pairs.some(p=>p.outgoing===5000),'Wrong personal calculation')
    assert(JSON.stringify(await audit())===JSON.stringify(sealed),'Sealed settlement changed')
    assert(JSON.stringify((await request(owner,root+'/calculations')).pairs)===JSON.stringify(ownCalc.pairs),'Owner balance changed')
    await request(member,root+'/delete','POST',undefined,403)
    await request(owner,root+'/expenses','POST',expense,409)
    await request(owner,root+'/expenses/'+saved.id,'PATCH',{...expense,amount:10002,expectedRevision:1},409,headers)
    await request(owner,root+'/expenses/'+saved.id,'DELETE',{expectedRevision:1},409,headers)
    await request(owner,root+'/settlements','POST',final,409,headers)
    const profileToken = new globalThis.URL(await issue(extra.id)).hash.slice('#profile-'.length)
    const results=await Promise.all([outsider,competitor].map(ctx=>request(ctx,'/api/invitations/join','POST',{profileToken},[200,404])))
    assert(results.filter(body=>body.participantId===extra.id).length===1,'Exactly one claimant must win')

    async function checkProfileRecovery(displayName, fault) {
      const profile = before.participants.find(person => person.displayName === displayName)
      const link = await issue(profile.id)
      const visitor = await (await guest()).newPage()
      const [preview] = await Promise.all([
        visitor.waitForResponse(origin + '/api/invitations/preview'),
        visitor.goto(link),
      ])
      const guestId = preview.request().headers()['x-expected-guest-id']
      assert(guestId, 'Preview must identify the guest')
      const join = visitor.getByRole('button', { name: 'Приєднатися як ' + displayName, exact: true })
      await join.waitFor()
      let writes = 0
      let checkedMembership = false
      await visitor.route(origin + '/api/invitations/join', async route => {
        writes++
        // Keep a duplicate from racing the real claim. The read and final checks count every attempt.
        if (writes > 1) return route.fulfill({ status: 409, json: { error: { code: 'already_joined' } } })
        assert(route.request().headers()['x-expected-guest-id'] === guestId, 'Claim changed guest')
        const response = await route.fetch()
        const receipt = await response.json()
        assert(response.ok() && receipt.roomId === room.id && receipt.participantId === profile.id,
          'Expected a committed profile claim before injecting receipt fault ' + fault)

        // Earlier background refetches must not consume the one-shot recovery response.
        await visitor.route(origin + '/api/rooms', serveRecoveryMembership, { times: 1 })
        if (fault === 'lost') return route.abort('failed')
        await route.fulfill({ response, json: { ...receipt, [fault]: globalThis.crypto.randomUUID() } })
      })

      async function serveRecoveryMembership(read) {
        assert(writes === 1, 'Duplicate profile claim during recovery test for ' + fault)
        assert(read.request().headers()['x-expected-guest-id'] === guestId, 'Membership check changed guest')
        const response = await read.fetch()
        const { rooms } = await response.json()
        const [joined] = rooms
        assert(rooms.length === 1 && joined.id === room.id && joined.participantId === profile.id,
          'The membership read must confirm the committed claim')
        checkedMembership = true
        // Prepend two partial matches so neither ID alone can identify the recovered membership.
        await read.fulfill({ response, json: { rooms: [
          { ...joined, participantId: max.id, name: 'Інший профіль' },
          { ...joined, id: globalThis.crypto.randomUUID() },
          joined,
        ] } })
      }

      await join.evaluate(button => {
        button.click()
        button.click()
      })
      const open = visitor.getByRole('dialog').getByRole('link')
      await open.waitFor()
      await join.and(visitor.locator('button:not([aria-busy])')).waitFor()
      assert(visitor.url() === link && await join.isDisabled(), 'An uncertain claim must recover before navigation')
      assert(await open.textContent() === 'Відкрити кімнату · ' + room.name, 'Recovery chose the wrong profile')
      assert(await open.getAttribute('href') === '/rooms/' + room.id, 'Recovery chose the wrong room')
      await open.click()
      await visitor.waitForURL(origin + '/rooms/' + room.id)
      assert(writes === 1 && checkedMembership, 'Expected a membership check without replay for ' + fault)
      await visitor.close()
    }

    await checkProfileRecovery('Гість 3', 'lost')
    await checkProfileRecovery('Гість 4', 'roomId')
    await checkProfileRecovery('Гість 5', 'participantId')

    const ownerTab=await owner.newPage()
    await ownerTab.goto(origin+'/rooms/'+room.id)
    await checkProfileDismissal(ownerTab, origin + root + '/profile-invitation')
    await ownerTab.getByRole('button',{name:'Видалити кімнату',exact:true}).click()
    const dialog=ownerTab.getByRole('dialog',{name:'Видалити кімнату?'})
    let posts=0, reads=0
    await ownerTab.route('**'+root+'/delete',async route=>{
      if(route.request().method()==='GET'){ reads++;return route.continue() }
      posts++
      const response=await route.fetch()
      assert(response.ok(),'Server did not accept deletion')
      await route.abort('failed')
    })
    await dialog.getByRole('button',{name:'Видалити кімнату'}).click()
    await dialog.getByRole('button',{name:'Перевірити стан'}).click()
    await dialog.getByRole('button',{name:'Готово'}).click()
    assert(posts===1 && reads===1,'Delete was replayed or not reconciled by GET')
    await ownerTab.waitForURL(origin+'/')
    for (const suffix of ['', '/calculations','/expenses','/settlements','/invitation']) await request(member,root+suffix,'GET',undefined,404)
    await request(competitor,'/api/invitations/preview','POST',{token},404)
    await request(competitor,'/api/invitations/join','POST',{profileToken},404)
    const allowance=await request(owner,'/api/rooms/allowance')
    assert(allowance.remaining===0 && allowance.resetAt===room.createdAt+86400,'Delete refunded creation')
    const otherOwner=await guest()
    const blockedRoom=await create(otherOwner,'Ще одна')
    const pendingOwner=await guest()
    const pending=await create(pendingOwner,'З чернеткою')
    const pendingPath='/api/rooms/'+pending.room.id
    const fullToken=new globalThis.URL(blockedRoom.invitationUrl).hash.slice(1)
    await request(member,'/api/invitations/join','POST',{token:fullToken,displayName:'Макс'},201)
    const soloPath='/api/rooms/'+blockedRoom.room.id
    const soloExpense=await request(otherOwner,soloPath+'/expenses','POST',{...expense,payerId:blockedRoom.room.participantId,consumerIds:[blockedRoom.room.participantId]},201)
    const observer=await guest()
    await request(observer,'/api/invitations/join','POST',{token:fullToken,displayName:'Оля'},201)
    const stale=await observer.newPage()
    // Keep the form on its pre-final snapshot to exercise the server refusal.
    await stale.routeWebSocket('**'+soloPath+'/live', () => {})
    await stale.goto(origin+'/rooms/'+blockedRoom.room.id)
    await stale.getByRole('button',{name:/^Люди,/}).click()
    await stale.getByRole('button',{name:'Додати людину'}).click()
    const addDialog=stale.getByRole('dialog',{name:'Люди'}).locator('form')
    await addDialog.getByRole('textbox').fill('Після фіналу')
    let writes=0
    stale.on('request',req=>{
      if(req.method()==='POST' && req.url()===origin+soloPath+'/participants') writes++
    })
    await request(otherOwner,soloPath+'/settlements','POST',{confirmed:true,selection:[{expenseId:soloExpense.expense.id,expectedRevision:soloExpense.expense.revision}]},201)
    const [refusal] = await Promise.all([
      stale.waitForResponse(res=>res.url()===origin+soloPath+'/participants' && res.request().method()==='POST'),
      addDialog.getByRole('button',{name:'Додати',exact:true}).click(),
    ])
    assert((await refusal.json()).error.code==='profile_creation_finalized','Stale form should receive the domain refusal')
    await addDialog.waitFor({state:'hidden',timeout:5000})
    await stale.keyboard.press('Escape')
    await stale.getByText('Пораховано',{exact:true}).waitFor()
    assert(writes===1 && await stale.getByRole('button',{name:'Додати людину'}).count()===0,'Refused form should refresh without a second write')
    const visitor=await (await guest()).newPage()
    await visitor.goto(blockedRoom.invitationUrl)
    await visitor.getByRole('region',{name:'Стан відкриття сторінки'}).getByText('Кімната недоступна.',{exact:true}).waitFor()
    assert(await visitor.getByRole('radio').count()===0,'No profiles should be offered')
    await request(pendingOwner,pendingPath+'/expenses','POST',{...expense,payerId:pending.room.participantId,consumerIds:[pending.room.participantId]},201)
    const listTab=await pendingOwner.newPage()
    await listTab.goto(origin)
    await listTab.getByRole('region',{name:'Мої кімнати'}).getByRole('button',{name:'Видалити кімнату'}).click()
    const remove=listTab.getByRole('dialog',{name:'Видалити кімнату?'})
    await remove.getByRole('button',{name:'Видалити кімнату'}).click()
    await remove.getByRole('button',{name:'Готово'}).click()
    assert(!(await request(pendingOwner,'/api/rooms')).rooms.length,'Pending-expense room still visible')
    return 'PASS: single-use claim at 15/15, lost and mismatched claim receipts, sealed balances, creation/finance guards, one claimant, direct deletion from both entry points, one lost-response write followed by status GET, stale add-person form refreshes after finalization'
  } finally {
    await Promise.all(contexts.map(ctx=>ctx.close()))
  }
}
