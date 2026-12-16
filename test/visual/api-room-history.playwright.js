// Real Worker + disposable D1; independent owner and member sessions.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders) => {
  const { origin, hostname } = new globalThis.URL(page.url())
  if (hostname !== '127.0.0.1') throw new Error('Use the disposable local Worker')
  const browser = page.context().browser()
  const owner = await browser.newContext()
  const member = await browser.newContext()
  const check = (ok, reason) => { if (!ok) throw new Error(reason) }
  const call = async (actor, path, method = 'GET', data, headers = {}) => {
    const response = await actor.request.fetch(origin+path, {method, data,
      headers: { ...await financeHeaders(actor, origin, path, method), ...headers }})
    if (!response.ok()) throw new Error(method+' '+path+' '+response.status()+' '+await response.text())
    return response.json()
  }
  const report = []
  try {
    await Promise.all([member,owner].map(actor => call(actor,'/api/session','POST')))
    const {room,joinCode} = await call(owner,'/api/rooms','POST',{name:'Історія',displayName:'Іра'})
    const join = await call(member,'/api/invitations/join','POST',{code:joinCode,displayName:'Іван'})
    const root = '/api/rooms/'+room.id
    const list = root+'/expenses'
    const tab = await member.newPage()
    tab.setDefaultTimeout(6000)
    const history = tab.getByRole('dialog',{name:'Вже пораховані'})
    const open = () => tab.getByRole('button',{name:/Вже пораховані/}).click()
    const close = () => tab.keyboard.press('Escape')
    const wake = () => tab.evaluate(() => {
      globalThis.dispatchEvent(new globalThis.Event('offline'))
      globalThis.dispatchEvent(new globalThis.Event('online'))
    })
    const traffic = []
    const matches = url => url.pathname === list && url.searchParams.has('pairedHistory')
    tab.on('request', request => {
      const url = new globalThis.URL(request.url())
      if (url.pathname.startsWith(root)) traffic.push(request.method()+' '+url.pathname.slice(root.length)+url.search)
    })
    const observed = async (label, action, expectedHint, count) => {
      traffic.length = 0
      const reading = tab.waitForResponse(response => matches(new globalThis.URL(response.url())))
      await action()
      const response = await reading
      const data = await response.json()
      const expectedPath = 'GET /expenses?include=active'+(expectedHint===undefined?'':'&knownFinalized='+expectedHint)+'&pairedHistory=1'
      if (count > 1) await history.getByRole('heading',{name:'Підрахунок №'+count,exact:true}).waitFor()
      else if (count === 1) await history.locator('.expense-card').first().waitFor()
      else await history.getByText('Ще немає порахованих витрат.').waitFor()
      check(traffic.join()===expectedPath, label+' got '+traffic.join())
      check((data.rounds===null)===(count===expectedHint) && (data.finalized===null)===(count===expectedHint), label+' paired shape')
      report.push({label,gets:traffic.length,hint:expectedHint ?? null,sealed:count})
    }
    const seal = async title => {
      const {expense} = await call(owner,list,'POST',{description:title,amount:1400,payerId:room.participantId,consumerIds:[join.participantId]})
      await call(owner,root+'/settlements','POST',{selection:[{expenseId:expense.id,expectedRevision:1}],confirmed:true})
    }
    const roomUrl = origin+'/rooms/'+room.id
    await tab.routeWebSocket('**/live', () => {})
    await tab.goto(roomUrl)
    await tab.getByRole('button',{name:'Додати витрату'}).waitFor()
    check(await tab.getByRole('button',{name:/Вже пораховані/}).count()===0,'No history entry before settlement')
    const cold = await call(member,list+'?include=active&pairedHistory=1')
    const zeroHint = list+'?include=active&knownFinalized=0&pairedHistory=1'
    const warm = await call(member,zeroHint)
    check(cold.rounds.length===0 && cold.finalized.length===0 && warm.rounds===null && warm.finalized===null,
      'Empty history has complete cold and reusable warm responses')
    await call(owner,root+'/participants','POST',{displayName:'Ольга'})
    await seal('Кава')
    const changed = await call(member,zeroHint)
    check(changed.rounds.length===1 && changed.finalized[0].description==='Кава','Settlement invalidates the empty hint')
    await wake()
    await tab.getByRole('button',{name:'Вже пораховані · 1'}).waitFor()
    await observed('cold settled history',open,undefined,1)
    await observed('settled reconnect',wake,1,1)
    await observed('visible tab focus',()=>tab.evaluate(() => {
      const doc = globalThis.document
      for (const visibilityState of ['hidden','visible']) {
        Object.defineProperty(doc, 'visibilityState', {configurable:true,value:visibilityState})
        doc.dispatchEvent(new globalThis.Event('visibilitychange', {bubbles:true}))
      }
      Reflect.deleteProperty(doc, 'visibilityState')
    }),1,1)
    const {room:current} = await call(owner,root)
    await call(owner,root+'/rename','POST',{name:'Гори', actorVersion:current.membershipVersion,nameRevision:current.nameRevision})
    await observed('peer rename',wake,1,1)
    await close()
    await tab.getByRole('heading',{name:/Гори/}).waitFor()
    check((await tab.locator('h1').innerText()).includes('Гори'),'Room heading refreshed with history')
    await tab.getByText('3/15', { exact: true }).waitFor()
    await tab.getByRole('button',{name:'Вже пораховані · 1'}).waitFor()
    await observed('warm reopen',open,1,1)
    const unavailable = route => route.fulfill({status:503,json:{error:{code:'read_failed'}}})
    await tab.route(matches, unavailable)
    await wake()
    await history.getByText('Не вдалося завантажити повну історію витрат.').waitFor()
    await tab.unroute(matches, unavailable)
    await observed('manual retry',()=>history.getByRole('button',{name:'Оновити історію'}).click(),1,1)

    const change = async action => {
      const {room:actor,participants} = await call(owner,root)
      const subject = participants.find(p=>p.id===join.participantId)
      return call(owner,root+'/membership','POST',{action,subjectId:subject.id,subjectVersion:subject.membershipVersion,
        actorVersion:actor.membershipVersion,rosterVersion:actor.rosterVersion})
    }
    await change('kick')
    await wake()
    await tab.waitForURL(origin+'/')
    check(!await history.count(),'Revoked scope must discard the open history')
    await change('grant')
    const preview = await call(member,'/api/invitations/preview','POST',{code:joinCode,versioned:true})
    await call(member,'/api/invitations/restore','POST',{code:joinCode,membershipVersion:preview.returning.membershipVersion,rosterVersion:preview.rosterVersion})
    await tab.goto(roomUrl)
    await tab.getByRole('button',{name:'Вже пораховані · 1'}).waitFor()
    await observed('returned membership starts cold',open,undefined,1)
    await history.getByRole('heading',{name:'Кава'}).waitFor()
    return report
  } finally { await Promise.all([owner.close(),member.close()]) }
}
