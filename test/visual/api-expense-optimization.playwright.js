// Run against a disposable local Worker. The previous producer/consumer protocol is recorded in Git.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- Playwright CLI invokes the scenario.
async (page) => {
  const startingUrl = new globalThis.URL(page.url())
  const { origin } = startingUrl
  const metered = startingUrl.searchParams.has('metered')
  const extraHTTPHeaders = metered ? {'X-Test-Capacity':'1'} : {}
  const measured = []
  const syncPath = 'room/expenses?include=active'
  const peerTraffic = []
  const assert = (condition, message) => { if (!condition) throw new Error(message) }
  assert(startingUrl.hostname === '127.0.0.1', 'Use disposable local data')
  const browser = page.context().browser()
  const owner = await browser.newContext({ extraHTTPHeaders, viewport: { width: 390, height: 844 }, reducedMotion: 'reduce' })
  const peer = await browser.newContext({ extraHTTPHeaders, viewport: { width: 1200, height: 840 }, reducedMotion: 'reduce' })
  const traffic = []
  const wait = (ms) => new Promise((resolve) => globalThis.setTimeout(resolve, ms))
  let phase = 'initial'
  const api = async (actor, method, path, data) => {
    if (actor === peer) peerTraffic.push({phase,method,path:path.replace(/\/api\/rooms\/[^/]+/,'room')})
    const response = await actor.request.fetch(origin + path, {
      method, data, headers: { Origin: origin, 'X-SplitParty-Finance': 'expense-allocation-v4' },
    })
    if (metered) measured.push({phase,actor:actor === peer ? 'peer' : 'owner setup',method,path:path.replace(/\/api\/rooms\/[^/]+/,'room'),...JSON.parse(response.headers()['x-test-capacity'])})
    assert(response.ok(), method + ' ' + path + ' returned ' + response.status())
    return response.json()
  }
  const button = (within, name) => within.getByRole('button', { name, exact: typeof name === 'string' })
  try {
    await Promise.all([owner, peer].map((actor) => api(actor, 'POST', '/api/session')))
    const { room, joinCode } = await api(owner, 'POST', '/api/rooms', { name: 'Оптимізація витрат', displayName: 'Мая' })
    await api(peer, 'POST', '/api/invitations/join', { code: joinCode, displayName: 'Іра' })
    const root = '/api/rooms/' + room.id
    const expensesPath = root + '/expenses'
    const tab = await owner.newPage()
    const requests = new WeakMap()
    tab.on('response', response => {
      const key = requests.get(response.request())
      const meters = response.headers()['x-test-capacity']
      if (metered && key && meters) measured.push({...key,actor:'owner tab',...JSON.parse(meters)})
    })
    tab.on('request', (request) => {
      const { pathname, search } = new globalThis.URL(request.url())
      if (pathname.startsWith('/api/')) {
        const info = {phase,method:request.method(),path:pathname.replace(root,'room') + search}
        requests.set(request,info)
        traffic.push(info)
      }
    })
    await tab.routeWebSocket('**/live', () => {})
    await tab.goto(origin + '/rooms/' + room.id)
    await button(tab, 'Додати витрату').waitFor()
    await wait(450)
    const sent = (step, method, path) => traffic.filter((row) => row.phase === step && row.method === method && (row.path === path || path === syncPath && row.path.startsWith(path + '&'))).length
    assert(sent('initial', 'GET', 'room/settlements') === 0, 'Initial round-summary request count')
    {
      assert(sent('initial','GET',syncPath) === 1 && !sent('initial','GET','room/expenses') && !sent('initial','GET','room'), 'Entry fetches one atomic room view')
    }
    const expense = tab.getByRole('dialog', { name: 'Додати витрату' })
    const historyButton = button(tab, /Вже пораховані/)
    const history = tab.getByRole('dialog', { name: 'Вже пораховані' })
    async function add(title) {
      await button(tab, 'Додати витрату').click()
      await expense.getByLabel('Назва витрати').fill(title)
      await expense.getByLabel('Сума').fill('25')
      return button(expense, 'Зберегти витрату').click()
    }
    phase = 'wake-closed'
    await owner.setOffline(true)
    await wait(100)
    await owner.setOffline(false)
    await wait(450)
    assert(sent('wake-closed','GET',syncPath) === 1,'One expense read on a closed-history wake')
    phase = 'save'
    await add('Покупка')
    await expense.waitFor({ state: 'hidden' })
    assert(sent('save', 'POST', 'room/expenses') === 1, 'Exactly one expense write')
    assert(sent('save', 'GET', syncPath) === 0, 'Confirmed expense reconciles the room once')
    phase = 'failed-refresh'
    const refreshPath = origin + expensesPath + '?include=active*'
    const failReceiptRead = route => route.continue({headers:{...route.request().headers(),'X-Test-Capacity':'1','X-Test-Receipt-Read-Failure':'1'}})
    await tab.route(origin+expensesPath,failReceiptRead)
    await add('Запис до помилки читання')
    await expense.waitFor({ state: 'hidden' })
    await tab.unroute(origin+expensesPath,failReceiptRead)
    phase = 'manual-retry'
    await button(tab, 'Оновити дані кімнати').click()
    await tab.getByRole('heading', {name: 'Запис до помилки читання', exact:true}).waitFor()
    assert(sent('failed-refresh', 'POST', 'room/expenses') === 1 && sent('manual-retry','POST','room/expenses') === 0, 'Confirmed refresh retry is read-only')

    {
      phase = 'overlap'
      const overlapPath = refreshPath
      let release, fetched
      const held = new Promise(resolve => { release = resolve })
      const arrived = new Promise(resolve => { fetched = resolve })
      const oldRead = async route => {
        const response = await route.fetch()
        if (metered) measured.push({phase,actor:'owner held GET (underlying)',method:'GET',path:syncPath,...JSON.parse(response.headers()['x-test-capacity'])})
        fetched()
        await held
        await route.fulfill({response}).catch(() => {}) // A superseded GET may already be aborted.
      }
      await tab.route(overlapPath,oldRead,{times:1})
      try {
        await owner.setOffline(true)
        await wait(100)
        await owner.setOffline(false)
        await Promise.race([arrived,wait(7000).then(() => {throw new Error('No overlapping snapshot')})])
        const {expenses} = await api(peer,'GET',expensesPath)
        const old = expenses.find(item => item.description === 'Запис до помилки читання')
        await api(owner,'DELETE',expensesPath+'/'+old.id,{expectedRevision:old.revision})
        await add('Нова після оновлення')
        await expense.waitFor({state:'hidden'})
      } finally { release() }
      await tab.getByRole('heading', {name:'Нова після оновлення',exact:true}).waitFor()
      await wait(200)
      assert(await tab.getByRole('heading', {name:'Запис до помилки читання',exact:true}).count() === 0,'Old GET cannot restore the removed expense')
      assert(sent('overlap','POST','room/expenses') === 1,'Overlapping read did not replay the POST')
    }

    {
      phase = 'late-receipt'
      let releaseReceipt, receiptArrived
      const held = new Promise(resolve => { releaseReceipt = resolve })
      const committed = new Promise(resolve => { receiptArrived = resolve })
      await tab.route(origin + expensesPath, async route => {
        const response = await route.fetch()
        receiptArrived(await response.json())
        await held
        await route.fulfill({ response })
      }, { times: 1 })
      try {
        await add('Затримана відповідь')
        const result = await Promise.race([committed, wait(7000).then(() => { throw new Error('Missing committed receipt') })])
        const removed = result.overview.expenses.find(item => item.description === 'Нова після оновлення')
        assert(removed, 'Held authorized receipt must contain the earlier row')
        await api(owner, 'DELETE', expensesPath + '/' + removed.id, { expectedRevision: removed.revision })
        await tab.evaluate(() => {
          const doc = globalThis.document
          for (const state of ['hidden', 'visible']) {
            Object.defineProperty(doc, 'visibilityState', { configurable: true, value: state })
            doc.dispatchEvent(new globalThis.Event('visibilitychange', { bubbles: true }))
          }
          Reflect.deleteProperty(doc, 'visibilityState')
        })
        await tab.locator('.expense-card').filter({ hasText: removed.description }).waitFor({ state: 'detached' })
      } finally { releaseReceipt() }
      await expense.waitFor({ state: 'hidden' })
      await tab.getByRole('heading', {name: 'Затримана відповідь', exact:true}).waitFor()
      assert(await tab.locator('.expense-card').filter({ hasText: 'Нова після оновлення' }).count() === 0,
        'A delayed receipt cannot restore a peer deletion observed after the write')
      assert(sent('late-receipt', 'POST', 'room/expenses') === 1, 'The late receipt must not replay the write')
    }

    phase = 'uncertain'
    let originalKey, originalId
    await tab.route(origin + expensesPath, async (route) => {
      if (route.request().method() !== 'POST') return route.fallback()
      const committed = await route.fetch()
      if (metered) measured.push({phase,actor:'owner lost POST (underlying)',method:'POST',path:'room/expenses',...JSON.parse(committed.headers()['x-test-capacity'])})
      assert(committed.status() === 201, 'The Worker committed the expense before connection loss')
      originalKey = route.request().headers()['idempotency-key']
      originalId = (await committed.json()).expense.id
      await route.abort('failed')
    }, { times: 1 })
    await add('Запис після обриву')
    const review = expense.getByRole('region', { name: 'Перевірка витрати' })
    await review.getByText('Запис після обриву', { exact: true }).waitFor()
    assert(sent('uncertain', 'POST', 'room/expenses') === 1, 'Uncertain write is not replayed')
    assert(sent('uncertain', 'GET', syncPath) === 0, 'Review uses the pending purchase without reading the list')
    phase = 'explicit-retry'
    const retry = tab.waitForResponse(response => response.url() === origin + expensesPath && response.request().method() === 'POST')
    await button(review, 'Повторити збереження').click()
    const receipt = await retry
    assert(originalKey && receipt.request().headers()['idempotency-key'] === originalKey, 'Explicit retry reuses the original key')
    assert(receipt.status() === 200 && (await receipt.json()).expense.id === originalId, 'Retry recovers the committed purchase')
    await expense.waitFor({ state: 'hidden' })
    assert(sent('explicit-retry', 'POST', 'room/expenses') === 1 && sent('explicit-retry', 'GET', syncPath) === 0,
      'One explicit retry reconciles the receipt without a separate overview read')
    phase = 'finalize'
    await tab.getByRole('button',{name:/^Порахувати всі/}).click()
    const confirm = tab.getByRole('dialog',{name:'Порахувати всі витрати?'})
    await button(confirm,'Підтвердити розрахунок').click()
    await confirm.waitFor({state:'hidden'})
    assert(sent('finalize', 'POST', 'room/settlements') === 1 && !sent('finalize','GET','room/settlements'),
      'One committed finalization without an eager history fetch')
    phase = 'history'
    await historyButton.click()
    await history.getByRole('heading',{name:'Запис після обриву',exact:true}).waitFor()
    await tab.keyboard.press('Escape')
    await history.waitFor({state:'hidden'})
    phase = 'reopen'
    await historyButton.click()
    await history.getByRole('heading',{name:'Покупка',exact:true}).waitFor()
    const reopen = traffic.filter(row => row.phase === 'reopen' && row.method === 'GET')
    assert(reopen.length === 1 && reopen[0].path.includes('pairedHistory=1') && reopen[0].path.includes('knownFinalized='),
      'Reopening verified history issues a single conditional read')
    return { traffic, peerTraffic, measured }
  } finally {
    await Promise.all([owner.close(), peer.close()])
  }
}
