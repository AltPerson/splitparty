# Running SplitParty tests

Start at the repository root with [Node and npm ci](../README.md#run-locally). Use disposable local data and keep reports outside the checkout. [Test discovery](../CONTRIBUTING.md#test-discovery) covers Vitest and the two TypeScript projects. On the Node 22 line use 22.22.0 or later to match React Router and load TypeScript helpers directly.

## Build and smoke

After one `npm ci`, [CI](../.github/workflows/ci.yml) runs [quality](../scripts/quality.py) on Linux. Typecheck, lint, unit tests, normal build and smoke, then public build and smoke run in order because both builds replace `dist`. In parallel, the [three D1 runs](#identity-and-local-d1) run one at a time. Either path failing stops the job. Logs are grouped by command with elapsed seconds. [Release](../scripts/public-release.test.mjs) and [migration](../scripts/public-migrations.test.mjs) tests exercise guards offline.

On pull requests only, the normal HTTP smoke is followed by [one Chromium expense scenario](visual/api-expense-smoke.playwright.js) before the public build. Set `GITHUB_EVENT_NAME=pull_request` for this combined path. The pinned Playwright CLI installs its matching headless shell on cache miss. The host needs Chromium system libraries. To exercise just that scenario after a normal build, run:

```sh
node node_modules/playwright-core/cli.js install --only-shell chromium
SPLITPARTY_PLAYWRIGHT_PACKAGE=playwright-core node test/visual/run.mjs api-expense-smoke
```

The PR runner rejects missing or different selections. Success requires the final assertion marker, clean teardown and zero browser or Node errors. Browser launch overlaps Worker readiness, so its timing is included in readiness. No screenshots or storage state are saved by this case.

To reproduce the combined check, run `python3 scripts/quality.py` from a clean checkout after installing dependencies. It requires Python 3.11+, Linux child adoption and read access to `/proc/thread-self/children` to stop detached Wrangler processes before removing temporary state. The runner checks these cleanup capabilities and all five ports before starting either path. Keep the Vitest, Vite, smoke and D1 completion messages in sync with the runner's evidence checks.

If your host lacks these prerequisites, run `npm run typecheck`, `npm run lint` and `npm test` separately, then run both build and smoke checks below and all [three local D1 modes](#identity-and-local-d1) one at a time.

| Check | Setup |
| --- | --- |
| Worker and client | `npm run build`, then `bash scripts/smoke-worker.sh`. The [script](../scripts/smoke-worker.sh) starts Vite preview on loopback port 4173, checks HTTP responses and stops its child on exit. Check that the port is free first. |
| Public invitations | In a fresh shell set `CLOUDFLARE_VITE_WRANGLER_CONFIG_PATH=wrangler.public.example.jsonc` and `SPLITPARTY_PUBLIC_ORIGIN=https://app.splitparty.workers.dev` for both `npm run build` and `bash scripts/smoke-worker.sh --public`. Requests go to local preview. |
| Browser runs | Rebuild without the public settings. Point `SPLITPARTY_PLAYWRIGHT_PACKAGE` at an installed Playwright package directory with Chromium available. For the language preview group, keep `VITE_LANGUAGE_PREVIEW=1` set for both build and test commands. The QR test requires both English invitation paths in preview. Restore a normal build afterward. |

## Identity and local D1

Run `node test/identity/run.mjs` with **one mode per invocation**. Check that its loopback ports are free. The [runner](identity/run.mjs) waits for its own Wrangler process to announce the expected address before checking migrations at `/__ready`. [Mode selection](identity/mode.mjs) rejects unknown flags and competing modes before setup. Run `node test/identity/check-mode.mjs` for invalid combinations and port overrides. Run `node test/identity/check-runner.mjs` for an occupied port, two competing Workers, interruption, timeout and concurrent test and cleanup errors. [Signal ownership](miniflare.mjs) lets the direct runner dispose Miniflare before deleting local D1, including when interrupted after SQLite creation, migrations or readiness. A signal during teardown still fails the run after cleanup. If a direct restart stalls, [launch tracking](ownership.mjs) stops only the owned workerd after 5s and waits for disposal before deleting SQLite. Run the SIGSTOP restart test on POSIX. Windows tests emit signals in the child.

Check the selected mode, suite assertions and final teardown line. [Runner](identity/runner.mjs) times migration setup, readiness and shutdown separately within the overall execution deadline. An interruption aborts requests. The runner waits for the owned process to close before removing its D1 directory. When adding a mode, update [the selector](identity/mode.mjs), the dispatch in [run.mjs](identity/run.mjs) and the positive and negative selection tests together.

| Mode | Ports | What runs |
| --- | --- | --- |
| No arguments | 8793, 8794 | Migration replay, HTTP and HTTPS cookie policy, session and recovery races, [profile access](identity/profile-access.mjs), [rooms](identity/rooms.mjs), [expenses](identity/expenses.mjs), [settlements](identity/settlements.mjs), calculator, lifecycle, capacity and admission |
| `--credential-cleanup-only` | 8798 | [Credential retention and cleanup](identity/credential-cleanup.ts) |
| `--guest-retention-only` | 8797 | Session rotation and [orphan cleanup](identity/guest-retention.ts) |
| `--legacy-upgrade-only` | 8793 | Settlement upgrade, [calculator cutover](identity/calculator-cutover.mjs) and [populated allocation upgrade](identity/allocation-upgrade.mjs) |
| `--lifecycle-only`, `--calculator-only` or `--capacity-only` | 8798 | [Lifecycle](identity/lifecycle.mjs), [calculator](identity/calculator.mjs) or [capacity and admission](identity/capacity.mjs) respectively |
| `--attempt-output=FILE` | 8795 | Attempt limits and UTC cohorts. Supply a new JSON path. |

CI runs the default suite and each retention mode separately. [Wrangler](identity/wrangler.jsonc) serves [the test Worker](identity/worker.ts). The runner stops its child before removing temporary D1 state. Add cases to the relevant suite and use its existing request helpers. For a new purchase, `send` adds the v5 protocol, guest and roster context and an operation key. Preserve explicit headers for replay and negative cases.

Add `--direct` to use [local workerd](identity/direct-runtime.mjs) without binding the listed ports. This tests cookie decisions on HTTP and HTTPS URLs but skips CLI startup and the TLS handshake. The populated legacy upgrade requires Wrangler and rejects `--direct`.

### Standalone checks

Run `node test/identity/<name>.mjs` separately.

| Name | Proof |
| --- | --- |
| [settlement-roster-race](identity/settlement-roster-race.mjs) | Holds the settlement selection while the roster changes, then checks rejection and refreshed retry. Optional JSON path. |
| [settlement-position](identity/settlement-position.mjs) | Upgrades historical rooms with 101 and 150 expenses and checks ordering, rollback and competing finalizers. |
| [capacity-plans](identity/capacity-plans.mjs) and [reference-backfill](identity/reference-backfill.mjs) | Compare SQLite plans across migration 0016 and check the 0025 backfill respectively. Pass an output path to the backfill check. |

## Visual scenarios

For #124, run `node test/visual/run.mjs api-entry-overlap api-room-management-failures interaction-states` for late Join, accepted deletion and held-button contrast. Run `node test/realtime/home-preview.mjs` for the two delivery orders of Join preview and Leave receipts, including the control and debt-free exit. Run `node test/realtime/activity.mjs` for Guide grip taps and interrupted drags with live notifications. Include both preview builds for the rollback and roster conflict cases in `expense-reload.mjs`.

Run `node test/visual/run.mjs api-settlement-conflicts` after a normal build, or omit the name for all scenarios. [run.mjs](visual/run.mjs) selects exact filename stems, removes duplicates and runs them in filename order. An unknown name rejects the whole selection. Match `VITE_LANGUAGE_PREVIEW` at build and run time for the language and legal checks.

For room changes, run `node test/visual/run.mjs api-room-management api-room-management-failures` for roster, duplicate submission, profile claims, lost writes, reconnect and deletion. The transfer checks previously in those two files now run independently via `node test/visual/run.mjs api-access-transfer api-access-transfer-failures`. They retain the real replacement cooldown, identity isolation, concurrent redemption and read-only recovery. Pass all four names for both groups. Keep `api-notifications` for the layout matrix and `api-invitation-qr` for the language-preview QR lifecycle.

For late membership receipts after Back, run `node test/visual/run.mjs api-entry-back api-entry-overlap`. The first covers a pending initial read. The second checks a newer Join or Create form with a cached list, including read-only recovery after a failed refresh.

- Add a `<name>.playwright.js` expression accepting `(page, financeHeaders)`. The [finance helper](visual/finance.mjs) supplies request headers. Scenarios can also accept the [room fixture](visual/room-fixture.mjs) as a third argument. Call it once per scenario and close its contexts in `finally`. All scenarios start at `/`. Use `expenseRoom` for pending, settled or larger real-room fixtures in separate browser contexts.
- Each scenario gets its own D1 state, Wrangler and browser. Most use the identity Worker. [Allocation upgrade](visual/api-allocation-upgrade.playwright.js) and [security hardening](visual/api-security-hardening.playwright.js) use the built Worker with populated fixtures. The QR and profile-access cases load jsQR from their output directories.
- Read `results.json` in the printed directory. A failed case sets a nonzero exit code and later cases still run. SIGINT, SIGTERM or SIGHUP interrupts the current case and stops selection. `timings` lists elapsed milliseconds for each phase reached. The first failure keeps its phase even if teardown adds a `cleanupFailure`.
- [Lifecycle](visual/lifecycle.mjs) supervises a separate [scenario process](visual/scenario.mjs). Setup has 180s for fixtures. Readiness has 90s for the Worker’s own assigned port, health check, Chromium and navigation. The scenario has 300s. Teardown allows 5s for disconnect and 25s for forced shutdown and state removal. Chromium uses a local Playwright server so the parent can stop it even if the test blocks. Use an init process in containers to reap descendants.
- Run `node test/visual/check-lifecycle.mjs` to check interruption, a [page error in a second context](visual/page-error-probe.js), short deadlines and a [rejected disconnect listener](visual/disconnect-probe.js) with real disposable fixtures. If cleanup cannot be confirmed, inspect `cleanup-pending.json` locally and verify the owned processes have exited before removing any leftover state.
- Use Playwright with the Browser `context` event (verified with 1.66.0). The runner observes context `weberror` events across tabs and popups until browser close. Either `pageErrors` or Node `unhandledRejections` fails the case. Failed HTTP responses and console messages alone do not.
- Check `result` for [contrast](visual/interaction-states.playwright.js) and other measurements. Register new public fields and fixed labels in [results.mjs](visual/results.mjs) and run `node test/visual/check-results.mjs`. Other text and keys are omitted, with null placeholders in tuples. Failures show the phase and a local source location when available. Use fixed, non-sensitive PNG names for relative `artifacts` paths. Keep the output directory local.

## Realtime

After a normal build, run `node test/realtime/check-frames.mjs` to inject malformed and unknown frames through the real WebSocket connection in browser, activity and draft-roster. Each case must reject during execution and release Chromium, the proxy and Miniflare.

Run `node test/realtime/<name>.mjs`. [runtime.mjs](realtime/runtime.mjs) bundles [the test Worker](realtime/worker.ts), applies migrations to local D1 and serves HTTP and WebSockets on an ephemeral loopback port. Use `runRealtime` for a scenario, `runReport` for a standalone JSON probe or [runBrowser](realtime/browser-runner.mjs) for Chromium. Register owned resources as soon as they are allocated. Each fixture gets fresh D1, a proxy and sockets. Only Chromium spans fixtures. The runner observes JavaScript errors in all its browser contexts and publishes standalone verdicts after cleanup.

Browser setup and each Worker setup have separate 30s deadlines. Proxy readiness has 30s and each scenario has 180s. SIGINT, SIGTERM and SIGHUP stop the current phase. Each close has 5s. [Launch ownership](ownership.mjs) tracks the Chromium tree, workerd and Miniflare's own loopback listener during setup. It allows a separate 5s for forced termination. Cleanup failures fail the run even after successful escalation. Run `node test/realtime/startup.mjs` with Chromium installed to exercise the failure paths. On Windows the interruption tests emit events because terminating a process does not deliver a catchable POSIX signal.

| Environment | Entry points under [test/realtime](realtime) |
| --- | --- |
| Local API, no client build | `api` checks HTTP upgrade rejections, delivery and costs. Run it again with `SPLITPARTY_FIVE_ROOMS=1` to replace the normal workload with capacity checks. `closing` covers retained sockets, capacity refusals after a successful upgrade and hibernation. Check meter coverage and reported limitations even on a pass. |
| DOM, no client build | `dom` uses optional jsdom. Install it outside the tree and set `SPLITPARTY_DOM_PACKAGE` to its package directory (tested with jsdom 31.3.0). The [in-memory bundle](realtime/dom.mjs) uses the normal language setting. It checks the summary and the peer’s open limits sheet through rollover. Scrolling and visibility are simulated. |
| Normal build and Chromium | `browser`, `activity`, `draft-roster`, `expense-departure-create`, `expense-departure-edit`. Run draft-roster without alternate assets to include the [picker fixture](realtime/expense-picker-component.mjs). |
| Headed browser | After a normal build on an unlocked Windows 11 desktop with Edge and space for two 560 px windows, run `node test/realtime/focus.mjs`. Elsewhere install full Playwright Chromium or set `SPLITPARTY_BROWSER_EXECUTABLE` to a full Chromium binary. Leave the disposable windows in the foreground. The runner disables focus emulation on the original CDP connection. Expect trusted blur and focus without hiding either window (5/5 → 4/5) and an explicit alarm repair returning `pong` without another `ready`, then a real tab switch with 1 → 0 → 1 subscriptions, a missed rename, an intact draft and no replay. A headless shell or simulated visibility cannot supply this evidence. |
| Language preview build and Chromium | `expense-departure-mobile`, `expense-leave`, `expense-offline`, `expense-recovery`, `expense-reload`, `room-layout`, `rounding`. Unset `BASELINE_ASSETS` for all current layout assertions. Give `room-layout` and `rounding` separate existing `SHOTS` directories to avoid overwriting screenshots with the same width. |

For `api`, `closing`, `dom` and `browser`, the optional first argument is a JSON path. For `activity`, `draft-roster` and the three `expense-departure-*` scripts it selects alternate client assets with the current Worker.

For [paired rollback](realtime/expense-reload.mjs), build both the current client and a separate [5a51104](https://github.com/AltPerson/splitparty/tree/5a51104aa39667fad99e826e6c1489ab3b5b2686) checkout with `VITE_LANGUAGE_PREVIEW=1`. Set `SPLITPARTY_V4_SOURCE` to the absolute path of that checkout outside this tree. That check swaps Worker and client while keeping the origin and D1.

## Reference measurements

- `node test/identity/run.mjs --direct --reference-output=FILE` fills a room to the current occupied limit with owner-only purchases. It checks every free profile remains removable and measures the active read separately from setup. Add `--baseline` for the room read or `--edit-probes` for description, amount, payer and delete costs. Both modes use the participant-scoped primary key from [0025](../migrations/0025_participant_reference_key.sql). Without `--direct`, Wrangler uses 8845 unless overridden by `SPLITPARTY_BENCHMARK_PORT`.
- `python test/identity/capacity-reference-probe.py` compares SQLite plans and VM steps on two 50-purchase rooms. It checks exact dense and sparse matches (50 and 5) for indexed and JSON reads. It deliberately retains the pre-0021 creation index until the final comparison. These are local query comparisons, not hosted D1 bills.

## Historical probes

Match the source revision, fixture and measurement window before comparing costs. Keep setup purchases outside measured requests. Script names below are relative to [test/identity](identity).

- **Lifecycle.** `node test/identity/beta-lifecycle.mjs . FILE access` runs the current [final-room checks](identity/final-room-access.mjs) from a clean checkout. The historical `ordinary`, `boundary`, `matched`, `deletion` and [guards](identity/beta-budget-checks.mjs) paths still use v4 purchase setup. Boundary runs with viewers bundle [lifecycle-worker.ts](realtime/lifecycle-worker.ts) for live connections. [free-only-report.py](identity/free-only-report.py) needs archived traces and matching source hashes.
- **HTTP comparisons.** `history-meter.mjs`, `expense-noop-probe.mjs`, `freshness-probe.mjs`, `quota-profile.mjs`, `reference-matrix.mjs` and `free-profile-sync-cost.mjs` depend on historical purchase behavior. In particular, the history and no-op fixtures create purchases with v4. Run them only on matched historical Workers. Keep the current v4 refusal and v5 replay checks in [expenses](identity/expenses.mjs). The [metered browser fixture](identity/metered-browser.mjs) starts Wrangler on a supplied port with its own D1 and a copy of the built client. Stop that instance yourself. Both this fixture and `free-profile-sync-cost.mjs` leave temporary state behind. After their processes exit, clean up only the directories created by your run.
- **Schema experiments.** `profile-access-compat.mjs`, `reference-maintenance.mjs` and `audit-layout-spike.mjs` require matched historical sources or fixtures.
- **Retired in #124.** [Archived sources](https://github.com/AltPerson/splitparty/tree/e3f23d2a59d7d018a9196a76f388d1f417dbd247/test/identity) and [failure evidence](https://github.com/AltPerson/splitparty/pull/123). The tight/flex `--budget-output` experiment, capacity model and pass3/pass4 reports assumed 100 slots, per-revisit renewals and a first-use ledger. The calculation matrix and reference alternatives seeded incompatible historical rounds or rosters. The session and allowance layout spikes targeted superseded store imports or tables. Retired options are rejected before setup. Use active capacity, calculator, lifecycle and attempt checks for current contracts.
