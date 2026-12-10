import { cloudflare } from '@cloudflare/vite-plugin'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig(() => {
  const publicOrigin = process.env.SPLITPARTY_PUBLIC_ORIGIN
  const site = publicOrigin ? new URL(publicOrigin) : undefined
  if (site && (site.protocol !== 'https:' || (publicOrigin !== site.origin && publicOrigin !== site.origin + '/'))) {
    throw new Error('SPLITPARTY_PUBLIC_ORIGIN must be an HTTPS origin without a path or credentials')
  }

  return {
    server: { headers: { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } },
    plugins: [react(), {
      name: 'splitparty-link-preview',
      transformIndexHtml() {
        if (!site) return
        const fields = {
          'og:url': site.href,
          'og:image': new URL('/brand/link-preview.jpg', site).href,
          'og:image:type': 'image/jpeg',
          'og:image:width': '1200',
          'og:image:height': '630',
          'og:image:alt': 'Друзі спілкуються за столом',
        }
        return Object.entries(fields).map(([property, content]) => ({ tag: 'meta', attrs: { property, content } }))
      },
    }, cloudflare({
      viteEnvironment: { name: 'worker' },
      persistState: process.env.SPLITPARTY_D1_STATE ? { path: process.env.SPLITPARTY_D1_STATE } : undefined,
    })],
    environments: {
      worker: { build: { sourcemap: true } },
    },
  }
})
