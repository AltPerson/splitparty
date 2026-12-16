// Run against the built Worker with fresh local D1 and ALLOW_LOCAL_HTTP.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by Playwright CLI
async (page) => {
  const base=new globalThis.URL(page.url()).origin
  if(new globalThis.URL(base).hostname!=='127.0.0.1') throw new Error('Use a dedicated local Worker')
  const browser=page.context().browser()
  const owner=await browser.newContext({reducedMotion:'reduce'})
  const guest=await browser.newContext({locale:'uk-UA',reducedMotion:'reduce'})
  const expect=(value,message)=>{if(!value)throw new Error(message)}
  const send=async(context,path,method='GET',data,extra={})=>{
    const response=await context.request.fetch(base+path,{method,data,
      headers:{Origin:base,'X-SplitParty-Finance':'expense-allocation-v4',...extra}})
    if(!response.ok()) throw new Error(method+' '+path+' => '+response.status()+' '+await response.text())
    return response.status()===204?null:response.json()
  }
  try {
    const {guestId}=await send(owner,'/api/session','POST')
    await send(guest,'/api/session','POST')
    const created=await send(owner,'/api/rooms','POST',{name:'Браузерна кімната',displayName:'Власник'})
    const root='/api/rooms/'+created.room.id
    const baseExpense=root+'/expenses'
    const invite=new globalThis.URL(created.invitationUrl)
    for(let i=0;i<14;i++) await send(owner,root+'/participants','POST',{displayName:'Профіль '+i})
    const draft={description:'Стара видалена витрата',amount:100,payerId:created.room.participantId,consumerIds:[created.room.participantId]}
    const {room}=await send(owner,root)
    for(let i=0;i<59;i++) {
      const {expense}=await send(owner,baseExpense,'POST',draft,{
        'X-SplitParty-Finance':'expense-create-v5','Idempotency-Key':globalThis.crypto.randomUUID(),
        'X-Expected-Guest-Id':guestId,'X-Membership-Version':String(room.membershipVersion),'X-Roster-Version':String(room.rosterVersion)})
      await send(owner,baseExpense+'/'+expense.id,'DELETE',{expectedRevision:expense.revision})
    }
    const tab=await owner.newPage()
    await tab.goto(base+'/rooms/'+created.room.id)
    await tab.getByRole('button',{name:/^Люди,/}).getByText('15/15',{exact:true}).waitFor()
    await tab.getByRole('button',{name:/^Люди,/}).click()
    await tab.getByRole('dialog',{name:'Люди'}).waitFor()
    expect(await tab.getByRole('button',{name:'Додати людину',exact:true}).count()===0,'Room add control visible at cap')

    await tab.keyboard.press('Escape')
    const guestTab=await guest.newPage()
    await guestTab.goto(invite.href)
    const offered=guestTab.getByRole('radio',{name:/Профіль 0/})
    await offered.waitFor()
    expect(await guestTab.getByText('Створити свій профіль',{exact:true}).count()===0,'New invite profile available at cap')
    await offered.check()
    await guestTab.getByRole('button',{name:/Приєднатися як Профіль 0/}).click()
    await guestTab.getByRole('button',{name:/^Люди,/}).getByText('15/15',{exact:true}).waitFor()
    await tab.reload()
    await tab.getByRole('button',{name:/^Люди,/}).getByText('15/15',{exact:true}).waitFor()

    const writes=[]
    const attempts=[]
    let arm='POST'
    await tab.route('**/api/rooms/'+created.room.id+'/expenses**',async(route)=>{
      const method=route.request().method()
      if(['POST','PATCH','DELETE'].includes(method)) attempts.push(method)
      if(method!==arm) return route.continue()
      arm=''
      const upstream=await route.fetch({maxRetries:0})
      writes.push([method,upstream.status()])
      if (!upstream.ok()) throw new Error(method+' did not commit: '+await upstream.text())
      await route.abort('failed')
    })
    const open=tab.getByRole('button',{name:'Додати витрату',exact:true})
    await open.click()
    const createDialog=tab.getByRole('dialog',{name:'Додати витрату',exact:true})
    await createDialog.getByRole('textbox',{name:'Назва витрати'}).fill('Витрата після churn')
    await createDialog.getByRole('textbox',{name:'Сума'}).fill('5')
    await createDialog.getByRole('button',{name:'Додати до витрати',exact:true}).click()
    const picker=tab.getByRole('dialog',{name:'Хто ділить витрату?',exact:true})
    expect(await picker.getByRole('button',{name:'Додати нову людину',exact:true}).count()===0,'Expense picker add control visible at cap')
    await picker.getByRole('button',{name:'Готово',exact:true}).click()
    await createDialog.getByRole('button',{name:'Зберегти витрату',exact:true}).click()
    const reviewed=createDialog.getByRole('region',{name:'Перевірка витрати'})
    await reviewed.getByText('Витрата після churn',{exact:false}).waitFor()
    await reviewed.getByRole('button',{name:'Повторити збереження',exact:true}).click()
    await createDialog.waitFor({state:'hidden'})

    arm='PATCH'
    const card=tab.getByRole('button',{name:'Редагувати витрату: Витрата після churn',exact:true})
    try { await card.click({timeout:5000}) }
    catch { throw new Error('Card missing: '+JSON.stringify({writes,attempts,list:await send(owner,baseExpense),
      page:await tab.locator('body').innerText()})) }
    const edit=tab.getByRole('dialog',{name:'Редагувати витрату',exact:true})
    await edit.getByRole('textbox',{name:'Назва витрати'}).fill('Редагована витрата')
    const save=edit.getByRole('button',{name:'Зберегти зміни',exact:true})
    await save.click()
    await edit.getByRole('alert').filter({hasText:'Збереження змін не підтверджено'}).waitFor()
    expect(attempts.join()==='POST,POST,PATCH','Lost edit was replayed without an explicit retry')
    const [conflict]=await Promise.all([
      tab.waitForResponse(response=>response.request().method()==='PATCH' && response.url().startsWith(base+baseExpense+'/')),
      save.click(),
    ])
    expect(conflict.status()===409 && conflict.request().postDataJSON().expectedRevision===1,
      'Explicit edit retry must conflict with the committed revision')
    await edit.getByRole('region',{name:'Перевірка витрати'}).getByText('Редагована витрата',{exact:true}).waitFor()
    await edit.getByRole('button',{name:'Переглянув зміни',exact:true}).click()

    arm='DELETE'
    await edit.getByRole('button',{name:'Видалити витрату',exact:true}).click()
    const confirmation=tab.getByRole('dialog',{name:'Видалити витрату?',exact:true})
    const remove=confirmation.getByRole('button',{name:'Підтвердити видалення',exact:true})
    await remove.click()
    await confirmation.getByText('Цю витрату вже видалено.',{exact:true}).waitFor()
    expect(await remove.isDisabled(),'Synced deletion blocks a second attempt')
    await tab.keyboard.press('Escape')
    await confirmation.waitFor({state:'hidden'})
    await edit.getByText('Цю витрату вже видалено.',{exact:true}).waitFor()
    expect(JSON.stringify(writes)===JSON.stringify([['POST',201],['PATCH',200],['DELETE',200]]),'Expected one commit per operation')
    expect(JSON.stringify(attempts)===JSON.stringify(['POST','POST','PATCH','PATCH','DELETE']),'Only explicit save retries are allowed')
    expect((await send(owner,baseExpense)).expenses.length===0,'The compact tombstone leaked into the active list')
    await tab.keyboard.press('Escape')
    await tab.getByRole('heading',{name:'Поки немає витрат'}).waitFor()
    const detail=await send(owner,root)
    const free=detail.participants.find((participant)=>!participant.claimed)
    await send(owner,root+'/remove-profile','POST',{participantId:free.id,
      actorVersion:detail.room.membershipVersion,rosterVersion:detail.room.rosterVersion})
    await tab.reload()
    await tab.getByRole('button',{name:/^Люди,/}).getByText('14/15',{exact:true}).waitFor()
    await tab.getByRole('button',{name:/^Люди,/}).click()
    await tab.getByRole('button',{name:'Додати людину',exact:true}).waitFor()
    return {removedBeforeBrowser:59,retainedCounterAndControls:true,claimAtCap:true,droppedCommittedResponses:writes,
      activeListAfterDelete:0,restoredAddAfterRefresh:true}
  } finally {
    await owner.close()
    await guest.close()
  }
}
