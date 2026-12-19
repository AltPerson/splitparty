import worker from './index'
import type { WorkerEnv } from './environment'

export { RoomSync } from './index'

type PublicEnv = WorkerEnv & { ASSETS: Fetcher }

const englishTitle = 'SplitParty — shared expenses with friends'
const englishDescription = 'Create a room, add shared expenses and see who owes whom.'
const englishMetadata = {
  'meta[name="description"], meta[property="og:description"]': englishDescription,
  'meta[property="og:title"]': englishTitle,
  'meta[property="og:locale"]': 'en_GB',
  'meta[property="og:image:alt"]': 'Friends chatting around a table',
}

function invitationPreview(english: boolean) {
  // A crawler canonicalizing to a tokenless URL can break the original invitation.
  const rewriter = new HTMLRewriter().on('meta[property="og:url"]', { element: (el) => { el.remove() } })
  if (english) {
    rewriter.on('html', { element: (el) => { el.setAttribute('lang', 'en') } })
    rewriter.on('title', { element: (el) => { el.setInnerContent(englishTitle) } })
    for (const [selector, value] of Object.entries(englishMetadata)) {
      rewriter.on(selector, { element: (el) => { el.setAttribute('content', value) } })
    }
  }
  return rewriter
}

let ukrainianInvitationPreview: HTMLRewriter | undefined
let englishInvitationPreview: HTMLRewriter | undefined

async function getInvitationHtml(request: Request, assets: Fetcher, url: URL) {
  // All variants use the same static shell. Its validators must not revalidate a transformed variant.
  const headers = new Headers(request.headers)
  for (const header of ['If-None-Match', 'If-Modified-Since', 'Range']) headers.delete(header)
  const response = await assets.fetch(new Request(request, { headers }))
  if (response.status !== 200 || !response.headers.get('Content-Type')?.startsWith('text/html')) return response

  const languages = url.searchParams.getAll('lang')
  const rewriter = languages.length === 1 && languages[0] === 'en'
    ? (englishInvitationPreview ??= invitationPreview(true))
    : (ukrainianInvitationPreview ??= invitationPreview(false))
  const rewritten = rewriter.transform(response)
  const output = new Headers(rewritten.headers)
  output.set('Cache-Control', 'no-store')
  for (const header of ['ETag', 'Last-Modified', 'Content-Length']) output.delete(header)
  return new Response(rewritten.body, { status: response.status, statusText: response.statusText, headers: output })
}

export default {
  scheduled: worker.scheduled,
  async fetch(request: Request, env: PublicEnv, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    const workersDev = url.hostname.endsWith('.workers.dev')
    if (workersDev && url.protocol === 'http:') {
      url.protocol = 'https:'
      return new Response(null, {
        status: 308,
        headers: { Location: url.href, 'Cache-Control': 'no-store' },
      })
    }

    const api = url.pathname === '/api' || url.pathname.startsWith('/api/')
    const invitation = request.method === 'GET' && url.pathname === '/join'
    const response = api ? await worker.fetch(request, env, ctx)
      : invitation ? await getInvitationHtml(request, env.ASSETS, url) : await env.ASSETS.fetch(request)
    if (!workersDev || url.protocol !== 'https:' || response.status === 101) return response

    const headers = new Headers(response.headers)
    headers.set('Strict-Transport-Security', 'max-age=31536000')
    // The shared asset policy allows same-origin fetches. Allow the exact WebSocket origin as well.
    const csp = headers.get('Content-Security-Policy')
    if (!api && csp) {
      headers.set('Content-Security-Policy', csp.replace(
        /(^|;\s*)connect-src 'self'(?=;|$)/,
        `$1connect-src 'self' wss://${url.host}`,
      ))
    }
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
  },
} satisfies ExportedHandler<PublicEnv>
