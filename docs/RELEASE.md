# Testing and release

## Local browser testing

Build with `npm run build`. Install Playwright and a compatible Chromium browser in a test environment. Set `SPLITPARTY_PLAYWRIGHT_PACKAGE` to the resolved Playwright module path if it is installed outside this repository. Set `SPLITPARTY_BROWSER_CHANNEL=msedge` to use installed Microsoft Edge.

```sh
node test/visual/run.mjs api-beta-permissions api-expenses api-room-currency api-pwa-manifest
```

For the English-language preview scenario, build with `VITE_LANGUAGE_PREVIEW=1` and run `node test/visual/run.mjs api-language-preview`. For absolute social-preview metadata, set `SPLITPARTY_PUBLIC_ORIGIN` to the approved HTTPS origin before building.

## Public release checks

- Prepare an ignored `wrangler.public.local.jsonc` from the example with the approved Worker, account and isolated D1 binding. Build with `CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH` pointing to the intended config. Verify the generated Worker config and matching assets before deploying.
- Verify the empty D1 binding, full migration chain and rollback. A rollback after creating a non-UAH room requires a currency-aware Worker and client or a temporary shutdown of financial routes.
- On the final HTTPS origin, verify the HTTP redirect, HSTS, security and cache headers, and a real room WebSocket upgrade. Verify Retry-After if a rate limit is activated.
- On physical Android and iPhone devices, verify PWA installation, Safari room flows, language and currency behavior, and the invitation preview in messaging apps.
- Measure a representative UTC day, including Worker-first static/PWA traffic, D1 and RoomSync. Planning targets are 80,000 Worker requests, 3.5 million D1 reads and 70,000 D1 writes per day.
- Add staging CD after verifying the protected environment, least-privilege credentials, and the first publication plan. CI runs local checks on every push and PR.
