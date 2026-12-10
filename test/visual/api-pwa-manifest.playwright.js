// Verify the built document and manifest through the local Worker and Edge.
// eslint-disable-next-line @typescript-eslint/no-unused-expressions -- invoked by Playwright CLI
async (page) => {
  const origin = new globalThis.URL(page.url()).origin
  const home = await page.goto(origin + '/')
  if (!home.headers()['content-security-policy']?.includes("manifest-src 'self'")) {
    throw new Error('Document CSP must allow the same-origin manifest')
  }
  const cdp = await page.context().newCDPSession(page)
  try {
    const result = await cdp.send('Page.getAppManifest')
    if (result.errors.length || !result.data) throw new Error('Invalid manifest: ' + JSON.stringify(result.errors))
    const manifest = JSON.parse(result.data)
    if (manifest.name !== 'SplitParty' || manifest.display !== 'standalone' ||
      manifest.id !== '/' || manifest.start_url !== '/' || manifest.scope !== '/') {
      throw new Error('Unexpected launch metadata')
    }
    for (const [size, purpose] of [[192, 'any'], [512, 'any'], [512, 'maskable']]) {
      const icon = manifest.icons.find(entry => entry.sizes === size + 'x' + size && (entry.purpose || 'any') === purpose)
      if (!icon) throw new Error('Missing app icon ' + size + ' ' + purpose)
      const response = await page.request.get(origin + icon.src)
      const png = await response.body()
      if (!response.ok() || !response.headers()['content-type']?.startsWith('image/png') ||
        png.readUInt32BE(16) !== size || png.readUInt32BE(20) !== size) {
        throw new Error('Invalid app icon ' + size)
      }
    }
    const eligibility = await cdp.send('Page.getInstallabilityErrors')
    // Playwright uses a private browser context for disposable local checks.
    const errors = eligibility.installabilityErrors.filter(error => error.errorId !== 'in-incognito')
    if (errors.length) {
      throw new Error('Edge installability errors: ' + JSON.stringify(errors))
    }
  } finally {
    await cdp.detach()
  }
  const invite = await page.request.get(origin + '/join#dummy-invitation-fragment')
  if (!invite.ok() || invite.headers()['cache-control'] !== 'no-store') {
    throw new Error('Invitation page must serve HTML without caching')
  }
  await page.evaluate(async ({ homeHtml, inviteHtml }) => {
    const metadata = html => Object.fromEntries([...new globalThis.DOMParser().parseFromString(html, 'text/html')
      .querySelectorAll('meta[property^="og:"]')].map(element => [element.getAttribute('property'), element.content]))
    const home = metadata(homeHtml)
    if (!home['og:title'] || !home['og:description'] || JSON.stringify(home) !== JSON.stringify(metadata(inviteHtml))) {
      throw new Error('Expected the same generic preview on the homepage and invitation')
    }
    if (inviteHtml.includes('dummy-invitation-fragment')) throw new Error('Invitation fragment leaked into HTML')
    if (home['og:image']) {
      const site = new globalThis.URL(home['og:url'])
      const image = new globalThis.URL(home['og:image'])
      if (site.protocol !== 'https:' || site.href !== site.origin + '/' ||
          image.href !== site.origin + '/brand/link-preview.jpg') {
        throw new Error('Social card must use absolute HTTPS URLs on the configured origin')
      }
    }
    const image = new globalThis.Image()
    image.src = '/brand/link-preview.jpg'
    await image.decode()
    if (image.naturalWidth !== 1200 || image.naturalHeight !== 630) throw new Error('Invalid share image dimensions')
  }, { homeHtml: await home.text(), inviteHtml: await invite.text() })
}
