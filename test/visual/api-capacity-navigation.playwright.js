// Measure only browser traffic; fixture API writes use the context request client.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by the visual runner.
async (page, financeHeaders) => {
  const start = new globalThis.URL(page.url())
  if (start.hostname !== '127.0.0.1') throw new Error('Use a disposable local Worker')
  const expenseLimit = 50
  const origin = start.origin
  const context = await page.context().browser().newContext({extraHTTPHeaders:{'X-Test-Capacity':'1'}})
  const check = (value,message) => { if (!value) throw new Error(message) }
  try {
    const tab = await context.newPage()
    tab.setDefaultTimeout(12000)
    await tab.addInitScript(() => { globalThis.documentInstance = globalThis.crypto.randomUUID() })
    let phase = 'landing'
    const traffic = [],documents = [], pending = []
    tab.on('request', request => {
      if (request.isNavigationRequest()) documents.push(phase)
    })
    tab.on('response', response => {
      const url = new globalThis.URL(response.url())
      if (!url.pathname.startsWith('/api/')) return
      const row = {phase,path:url.pathname.replace(/\/rooms\/[\da-f-]{36}/,'/rooms/:id')+url.search,method:response.request().method()}
      pending.push(response.allHeaders().then(headers => {
        const meter=headers['x-test-capacity']
        if (meter) traffic.push({...row,calls:JSON.parse(meter).calls,reads:JSON.parse(meter).reads,writes:JSON.parse(meter).writes})
      }))
    })
    const api=async (path,method='GET',data) => {
      const response=await context.request.fetch(origin+path,{method,data,headers: await financeHeaders(context, origin, path, method)})
      check(response.ok(),method+' '+path+' returned '+response.status())
      return response.json()
    }
    await tab.goto(origin)
    await tab.getByRole('link',{name:'Створити кімнату'}).waitFor()
    phase='create'
    await tab.getByRole('link',{name:'Створити кімнату'}).click()
    await tab.getByRole('textbox',{name:'Назва кімнати'}).fill('Вимірювання навігації')
    await tab.getByRole('textbox',{name:'Як тебе називати?'}).fill('Мая')
    await tab.getByRole('button',{name:'Створити кімнату',exact:true}).click()
    await tab.getByRole('button',{name:'Запросити друзів'}).waitFor()
    const path='/api'+new globalThis.URL(tab.url()).pathname
    const {room}=await api(path)
    const people=[room.participantId]
    for(let i=1;i<15;i++) people.push((await api(path+'/participants','POST',{displayName:'Учасник '+i})).id)
    const selection=[]
    for(let i=0;i<expenseLimit;i++){
      const {expense}=await api(path+'/expenses','POST',{description:'Витрата '+i,amount:1500,payerId:people[0],consumerIds:people})
      selection.push({expenseId:expense.id,expectedRevision:expense.revision})
    }
    await api(path+'/settlements','POST',{selection,confirmed:true})
    phase='history'
    await tab.getByRole('button',{name:/Вже пораховані/}).click()
    const history=tab.getByRole('dialog',{name:'Вже пораховані'})
    await history.getByRole('heading',{name:/^Витрата \d+$/}).first().waitFor()
    await tab.keyboard.press('Escape')
    phase='calculation'
    await tab.getByRole('button',{name:/Мої розрахунки/}).click()
    const dialog=tab.getByRole('dialog',{name:'Мої розрахунки'})
    const first=dialog.locator('.personal-explanation').first()
    await first.locator('summary').waitFor()
    const closed=await dialog.locator('.explanation-body li').count()
    check(closed===0,'Unexpected initial contribution DOM '+closed)
    await first.locator('summary').click()
    await first.locator('li').first().waitFor()
    check(await first.locator('li').count()===expenseLimit,'Expanded pair needs all room expenses')
    await tab.keyboard.press('Escape')
    phase='back'
    const before=await tab.evaluate(()=>globalThis.documentInstance)
    await tab.getByRole('link',{name:'До моїх кімнат'}).click()
    const enter=tab.getByRole('link',{name:/Увійти до кімнати/})
    await enter.waitFor()
    phase='reopen'
    await enter.click()
    await tab.getByRole('button',{name:'Вже пораховані · '+expenseLimit}).waitFor()
    const sameDocument=before===await tab.evaluate(()=>globalThis.documentInstance)
    check(sameDocument,'Unexpected document navigation')
    await Promise.all(pending)
    return {documents,closedContributions:closed,expandedContributions:expenseLimit,sameDocument,traffic}
  } finally {await context.close()}
}
