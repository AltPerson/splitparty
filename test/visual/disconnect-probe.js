// Intentionally excluded from normal *.playwright.js discovery.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- check-lifecycle runs this expression.
async page => {
  page.context().browser().once('disconnected', async () => {
    throw Error('disconnect probe')
  })
}
