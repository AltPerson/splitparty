// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders) => {
  const base = new globalThis.URL(page.url()).origin
  const browser = page.context().browser()
  const contexts = []
  const checks = []
  const check = (condition, message) => { if (!condition) throw new Error(message); checks.push(message) }
  async function api(tab, path, status, method='GET', data, headers={}) {
    const response=await tab.request.fetch(base+path,{method,data,headers: { ...await financeHeaders(tab, base, path, method), ...headers }})
    if(response.status()!==status)throw new Error(method+' '+path+' expected '+status+', received '+response.status()+' '+await response.text())
    return response.json()
  }
  async function client(){
    const context=await browser.newContext()
    contexts.push(context)
    const tab=await context.newPage()
    await api(tab,'/api/session',201,'POST')
    return tab
  }
  try {
    const owner=await client(), observer=await client(), unrelated=await client(), departing=await client()
    const created=await api(owner,'/api/rooms',201,'POST',{name:'Кімната',displayName:'Анна'})
    const room=created.room, root='/api/rooms/'+room.id, endpoint=root+'/calculations'
    const joined=await api(observer,'/api/invitations/join',201,'POST',{code:created.joinCode,displayName:'Іра'})
    await api(departing,'/api/invitations/join',201,'POST',{code:created.joinCode,displayName:'Марія'})
    await observer.goto(base+'/rooms/'+room.id)
    const button=observer.getByRole('button',{name:'Мої розрахунки',exact:true})
    const dialog=observer.getByRole('dialog',{name:'Мої розрахунки'})
    const isCombined=url=>url.pathname===root+'/expenses' && url.searchParams.get('include')==='active' &&
      url.searchParams.get('personal')==='1'
    const match=r=>r.request().method()==='GET' && isCombined(new globalThis.URL(r.url()))
    let standaloneReads=0
    observer.on('request',r=>{if (new globalThis.URL(r.url()).pathname===endpoint) standaloneReads++})
    async function open(){
      const [res]=await Promise.all([observer.waitForResponse(match),button.click()])
      await dialog.waitFor()
      return (await res.json()).personal
    }
    const close=async()=>{await observer.keyboard.press('Escape');await dialog.waitFor({state:'hidden'})}
    // Before settlement only the API exposes personal projections, not the room controls.
    await observer.getByRole('heading',{name:'Поки немає витрат'}).waitFor()
    check(await button.count()===0,'No balance entry in an empty room')
    const combined=root+'/expenses?include=active&personal=1'
    const cold=(await api(observer,combined,200)).personal
    check(cold.hasFinalized===false && cold.pairs.length===0 && !cold.pendingInvolvement,'Cold empty response is complete')
    const hint='&knownCalculation='+cold.participantId+'.'+cold.revision+'.'+cold.rosterVersion
    const {expense}=await api(owner,root+'/expenses',201,'POST',{description:'Вечеря',amount:1350,payerId:room.participantId,consumerIds:[joined.participantId]})
    const pending=(await api(observer,combined+hint,200)).personal
    check(pending.pairs===null && pending.hasFinalized===null && pending.pendingInvolvement,'Warm response carries fresh pending involvement')
    await api(owner,root+'/settlements',201,'POST',{selection:[{expenseId:expense.id,expectedRevision:1}],confirmed:true})
    const changed=(await api(observer,combined+hint,200)).personal
    check(changed.pairs?.[0]?.outgoing===1350 && changed.hasFinalized && !changed.pendingInvolvement,'Peer finalization invalidates both financial fields')
    await button.waitFor()
    const settled=await open()
    check(settled.hasFinalized && settled.pairs?.[0]?.outgoing===1350,'First dialog read fetches settled balances')
    await dialog.getByText('Анна',{exact:true}).waitFor()
    await close()
    await api(owner,root+'/rename',200,'POST',{name:'Нова кімната',actorVersion:room.membershipVersion,nameRevision:room.nameRevision})
    const renamed=await open()
    check(renamed.pairs===null && renamed.room.name==='Нова кімната','Warm read returns current room name')
    check(await dialog.getByText('Нова кімната',{exact:true}).count()===0,'Personal calculations omit the redundant room badge')
    await dialog.getByText('Анна',{exact:true}).waitFor()
    await close()
    const departingRoom=(await api(departing,root,200)).room
    await api(departing,root+'/membership',200,'POST',{action:'leave',actorVersion:departingRoom.membershipVersion,rosterVersion:departingRoom.rosterVersion})
    const roster=await open()
    check(roster.rosterVersion>renamed.rosterVersion && roster.pairs?.[0]?.peer.name==='Анна','Peer roster mutation refreshes the financial projection')
    await dialog.getByText('Анна',{exact:true}).waitFor()
    await close()
    const hinted=endpoint+'?knownCalculation='+roster.participantId+'.'+roster.revision+'.'+roster.rosterVersion
    const wrongViewer=await api(owner,hinted,200)
    check(wrongViewer.pairs?.[0]?.incoming===1350 && wrongViewer.participantId===room.participantId,'Another member gets their own authoritative projection')
    await api(unrelated,hinted,404)
    let writes=0
    const recordWrite=request=>{if(request.method()!=='GET' && request.url().includes(root))writes++}
    observer.on('request',recordWrite)
    const unavailable=route=>route.fulfill({status:503,json:{error:{code:'service_unavailable'}}})
    await observer.route(isCombined,unavailable)
    await button.click()
    const retry=dialog.getByRole('button',{name:'Оновити розрахунки'})
    await retry.waitFor()
    check(await dialog.locator('.calculation-pair').count()===0,'A failed refresh hides cached financial data')
    await observer.unroute(isCombined,unavailable)
    const [retried]=await Promise.all([observer.waitForResponse(match),retry.click()])
    check((await retried.json()).personal.pairs===null && writes===0,'Manual recovery revalidates the cached result using only GET')
    check(standaloneReads===0,'Active panels never start a second standalone calculation read')
    await dialog.getByText('Анна',{exact:true}).waitFor()
    await close()
    observer.off('request',recordWrite)
    const current=(await api(observer,root,200)).room
    await api(observer,root+'/membership',200,'POST',{action:'leave',actorVersion:current.membershipVersion,rosterVersion:current.rosterVersion})
    const former=await api(observer,hinted,200)
    check(former.participantId===roster.participantId && former.pairs?.[0]?.outgoing===1350,'Former participant retains the same personal financial history')
    await api(owner,root+'/delete',200,'POST')
    await api(observer,hinted,404)
    check(true,'Deleted room and unrelated session reject the hint')
    return checks
  } finally { for(const context of contexts)await context.close() }
}
