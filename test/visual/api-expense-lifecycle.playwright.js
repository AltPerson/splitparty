// Run against the disposable metered browser Worker.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner
async (page, financeHeaders) => {
  const origin = new globalThis.URL(page.url()).origin
  if (!origin.startsWith('http://127.0.0.1:')) throw new Error('Expected a disposable local Worker')
  const browser = page.context().browser()
  const check = (ok, msg) => { if (!ok) throw new Error(msg) }
  const completed = []
  for (const scenario of ['finalized','deleted','revoked','pending','impact']) {
    const owner = await browser.newContext()
    const member = await browser.newContext()
    const former = scenario==='impact' ? await browser.newContext() : undefined
    const api = async (actor,path,method='GET',data,headers={}) => {
      const res = await actor.request.fetch(origin+path,{method,data,headers: { ...await financeHeaders(actor, origin, path, method), ...headers }})
      check(res.ok(),method+' '+path+' '+res.status())
      return res.json()
    }
    try {
      await Promise.all([owner,member].map(actor=>api(actor,'/api/session','POST')))
      const {room,joinCode} = await api(owner,'/api/rooms','POST',{name:'Перевірка витрати',displayName:'Оля'})
      const joined = await api(member,'/api/invitations/join','POST',{code:joinCode,displayName:'Іра'})
      const root = '/api/rooms/'+room.id
      const list = root+'/expenses'
      let consumer = joined.participantId
      if (former) {
        await api(former,'/api/session','POST')
        consumer=(await api(former,'/api/invitations/join','POST',{code:joinCode,displayName:'Іван'})).participantId
      }
      const {expense} = await api(member,list,'POST',{description:'Кава',amount:2500,payerId:room.participantId,consumerIds:[consumer]})
      if (former) {
        const {room:r}=await api(former,root)
        await api(former,root+'/membership','POST',{action:'leave',actorVersion:r.membershipVersion,rosterVersion:r.rosterVersion})
      }
      const detail = list+'/'+expense.id
      const tab = await member.newPage()
      const writes = []
      tab.on('request',req=>{ if(req.url().includes('/api/') && req.method()!=='GET') writes.push(req.method()) })
      // Isolate the explicit revalidation path from push updates; other browser tests exercise realtime.
      await tab.routeWebSocket('**'+root+'/live', () => {})
      await tab.goto(origin+'/rooms/'+room.id)
      await tab.getByRole('button',{name:'Редагувати витрату: Кава'}).press('Enter')
      const editor = tab.getByRole('dialog',{name:'Редагувати витрату'})
      await editor.getByLabel('Назва витрати').fill('Незбережена чернетка')
      if (scenario==='deleted') await editor.getByRole('button',{name:'Видалити витрату'}).click()
      if (former) {
        await editor.getByLabel('Сума').fill('26')
        await editor.getByRole('button',{name:'Зберегти зміни'}).click()
      }
      const front = former ? tab.getByRole('dialog',{name:'Перевір зміни для колишніх учасників'}) :
        scenario==='deleted' ? tab.getByRole('dialog',{name:'Видалити витрату?'}) : editor
      await front.waitFor()
      if (former) check(writes.splice(0).join()==='PATCH','One explicit edit requested impact confirmation')
      const action = front.getByRole('button',{name:former?'Підтвердити зміни':scenario==='deleted'?'Підтвердити видалення':'Зберегти зміни'})
      const wake = async () => {
        await member.setOffline(true)
        await tab.waitForTimeout(100)
        await member.setOffline(false)
      }
      if (scenario==='pending') {
        // An intervening snapshot omits a pending row. The successful detail must reconcile it.
        await tab.route(origin+list+'?include=active*',async route=>{
          const response=await route.fetch({url:origin+list+'?include=active'})
          const snapshot = await response.json()
          // Older Workers have no revision token. Reconciliation must read an authoritative full overview.
          delete snapshot.syncRevision
          await route.fulfill({response,json:{...snapshot,expenses:[]}})
        },{times:1})
      } else if (scenario==='deleted') await api(member,detail,'DELETE',{expectedRevision:expense.revision})
      else {
        const {room:r}=await api(owner,root)
        await api(owner,root+'/settlements','POST',{selection:[{expenseId:expense.id,expectedRevision:expense.revision}],
          confirmed:true,...(former && {confirmDeparted:true})},{'X-Membership-Version':String(r.membershipVersion),'X-Roster-Version':String(r.rosterVersion)})
      }
      let reads=0, release
      const oldResponse = Promise.withResolvers()
      const held = new Promise(resolve=>{release=resolve})
      await tab.route(origin+detail,async route=>{
        reads++
        if (reads<=2) return route.fulfill({status:503,json:{error:{code:'expense_operation_failed'}}})
        if (scenario==='revoked') {
          const old = await route.fetch()
          oldResponse.resolve(old.status())
          await held
          await route.fulfill({response:old}).catch(()=>{})
        } else await route.continue()
      })
      await wake()
      await front.getByText('Не вдалося перевірити стан витрати.').waitFor()
      check(reads===2 && await action.isDisabled(),'Writes disabled after two failed GETs')
      if (scenario!=='deleted' && !former) check(await editor.getByRole('button',{name:'Видалити витрату'}).isDisabled(),'Delete trigger must be disabled')
      const recoveryGets = []
      tab.on('request', req => {
        const url = new globalThis.URL(req.url())
        if (req.method()==='GET' && url.pathname.startsWith('/api/')) recoveryGets.push(url.pathname+url.search)
      })
      await front.getByRole('button',{name:'Перевірити стан витрати'}).click()
      if (scenario==='revoked') {
        try {
          await front.getByText('Перевіряємо стан витрати…').waitFor()
          check(await oldResponse.promise === 200,'Held detail must have been authorized before the kick')
          const {room:live,participants}=await api(owner,root)
          await api(owner,root+'/membership','POST',{action:'kick',subjectId:joined.participantId,
            subjectVersion:participants.find(p=>p.id===joined.participantId).membershipVersion,
            actorVersion:live.membershipVersion,rosterVersion:live.rosterVersion})
          await wake()
          await editor.waitFor({state:'hidden'})
        } finally { release() }
        await tab.waitForTimeout(200)
        check(!await editor.count(),'Old detail must not reopen the editor')
      } else if (scenario==='pending') {
        await action.and(editor.locator('button:enabled')).waitFor()
        check(await editor.getByLabel('Назва витрати').inputValue()==='Незбережена чернетка','Draft survived reconciliation')
      } else {
        await front.getByText(scenario==='deleted'?'Цю витрату вже видалено.':'Цю витрату вже пораховано. Її більше не можна змінити.').waitFor()
        check(await action.isDisabled(),'Terminal state is read-only')
      }
      check(reads===3 && !writes.length,'Manual retry must issue one detail GET and zero writes')
      if (scenario!=='revoked') {
        const expected = scenario==='pending' ? [detail,list+'?include=active'] : [detail]
        check(recoveryGets.map(path=>path.split('&since=')[0]).join()===expected.join(),'Unexpected recovery GETs: '+recoveryGets.join())
      }
      completed.push({scenario,detailReadsIncludingFailures:reads,retryDetailReads:1,retryTotalGets:recoveryGets.length,
        retryPaths:recoveryGets.map(url=>url.replace(root,'room').replace(expense.id,'expense')),writes:writes.length})
    } finally { await Promise.all([owner.close(),member.close(),former?.close()]) }
  }
  return completed
}
