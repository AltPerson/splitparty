# Contributor map

Work on the application from `master`. Start with [the local setup](README.md#run-locally) and [working agreements](AGENTS.md). Run commands from the repository root after `npm ci`. Use disposable local data.

## Test discovery

| Check | What it tells you |
| --- | --- |
| `npx vitest list --filesOnly` | Lists unit and contract tests. [Vitest config](vitest.config.ts) keeps the [default exclusions](https://vitest.dev/config/exclude) and skips `.wrangler` directories at any depth, including old checkouts. |
| `npm test` | Runs those suites, including [offline discovery checks](scripts/discovery.test.mjs). To add a suite, put a `.test.ts` or `.test.mjs` file next to the code it covers. |
| `npx tsc --noEmit -p tsconfig.worker.json --listFilesOnly` | Lists the Worker project inputs. Look for `test/identity/worker.ts`, `test/realtime/worker.ts` and `test/realtime/lifecycle-worker.ts`. |
| `npm run typecheck` | Checks the [client](tsconfig.json) and [Worker](tsconfig.worker.json) projects. Listing inputs alone skips type diagnostics. |

## Worker fixtures and browser runs

The following checks run separately from Vitest. On Node 22.13–22.17 add `--experimental-strip-types` after `node` in every command below. Both the scripts and their helpers can import TypeScript. For example, run `node --experimental-strip-types test/realtime/draft-roster.mjs`.

- **Identity and local D1** — [run.mjs](test/identity/run.mjs) starts [the identity Worker](test/identity/worker.ts) using [Wrangler](test/identity/wrangler.jsonc). Run `node test/identity/run.mjs`, then separate invocations with `--credential-cleanup-only`, `--guest-retention-only` or `--legacy-upgrade-only`.
- **Settlement race** — `node test/identity/settlement-roster-race.mjs` bundles [the application Worker](worker/index.ts) with a local barrier at the [selection read](worker/settlement-store.ts). A stale roster must hide the selected row. A later write refusal can return the same conflict, so the [test](test/identity/settlement-roster-race.mjs) checks both the row count and the response.
- **Realtime** — `node test/realtime/api.mjs` drives [runtime.mjs](test/realtime/runtime.mjs), which bundles [the realtime Worker](test/realtime/worker.ts) with local D1 and SQLite Durable Objects. The viewer mode of [the historical lifecycle benchmark](test/identity/beta-lifecycle.mjs) bundles [a different Worker](test/realtime/lifecycle-worker.ts). It forwards live connections to realtime and other requests to identity. Its historical purchase setup still uses v4.
- **Browser** — Build the normal client with `npm run build`. Set `SPLITPARTY_PLAYWRIGHT_PACKAGE` to an installed Playwright package directory with Chromium available. Run `node test/visual/run.mjs api-settlement-conflicts` for one scenario or omit the name for all [visual scenarios](test/visual). Run `node test/realtime/draft-roster.mjs` separately for the [embedded picker fixture](test/realtime/expense-picker-component.mjs). Its esbuild imports are strings, so check them when moving components.
