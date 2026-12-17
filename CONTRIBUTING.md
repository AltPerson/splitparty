# Contributor map

Work on the application from `master`. Start with [the local setup](README.md#run-locally) and [working agreements](AGENTS.md). Run commands from the repository root after `npm ci`. Use disposable local data.

## Find a screen

[index.html](index.html) loads [main.tsx](src/main.tsx). `Routes` handles location changes, history and navigation feedback. For a live page follow [RealApp](src/real-app.tsx) into the named component below. Check the examples with `node test/visual/run.mjs <name>`.

| Location or action | Follow the data | Example check |
| --- | --- | --- |
| `/` and `/#my-rooms` | [Landing](src/room-entry.tsx) → `Memberships`, `FormerRooms` and `RoomCreationLimits`. Session verification gates the room list. Global availability and the guest’s daily allowance are separate reads. | `api-beta-room-daily-creation` |
| `/create` | [CreateRoom](src/rooms/create/CreateRoom.tsx) connects [CreateRoomForm](src/rooms/EntryForm.tsx) to the guest session and [creation limits](src/rooms/create/use-creation-limits.ts). | `api-room-entry-network` |
| `/join` and `/#return-<id>` | `JoinRoom` accepts a guest-scoped code draft or a preview from `LinkEntry`. Ordinary joins use [JoinPreview](src/join-preview.tsx). Returning members get a separate confirmation. `ProfileInvitationEntry` handles profile links. | `api-invitation-preview` |
| `/rooms/:id` | `RealRoom` reads the active snapshot. `RoomShell` composes [expenses](src/live-expenses.tsx), [people and membership actions](src/room-management.tsx), rename, delete and `RoomInvitation` with [QR sharing](src/share-qr.tsx). | `api-room-management` |
| Expense editor and history | [LiveExpenseEditor](src/live-expenses.tsx) opens [ExpenseForm](src/expenses.tsx). [LiveSettlementDialog and LiveSettlementHistory](src/live-settlements.tsx) own selection, confirmation and round detail. | `api-expense-optimization`, `api-settlement-conflicts` |
| `/#calculations-<id>` and `/rooms/:id/settlements` | [LiveCalculations](src/live-calculations.tsx) opens over the landing page. The in-room view uses the combined room snapshot. Both use [calculation views](src/calculations.tsx). | `api-calculation-reuse` |
| `/recover` and `/connect` | [RecoveryDialog and RecoveryPrompt](src/recovery.tsx) issue or redeem access. The prompt covers an inert landing page. Keep secrets in the fragment. [Status checks](src/recovery-session-status.ts) detect a transferred session. | `api-profile-access`, `api-recovery-session-status` |
| `/#guide`, `/#privacy`, `/#terms` | [Guide](src/guide.tsx), [privacy](src/privacy.tsx) and [terms](src/terms.tsx) load on demand. A direct link replaces the screen. Opening from the footer preserves the underlying page. | `api-legal-notices` |
| `/#preview` | `demoModes` in [main.tsx](src/main.tsx) selects [App](src/App.tsx) on the root path. Follow `#walkthrough/start`, `#welcome`, `#join`, `#participants`, `#expenses`, `#examples/debts` and the closed, empty, recovery, loading and error examples. [demo.ts](src/demo.ts) supplies fixtures. `App` owns local edits and saves new expenses only in walkthrough mode. | `product-walkthrough` |

[Language](src/language.tsx), [sheets and icons](src/ui.tsx) and [notifications](src/notifications.tsx) span screens. Start with the stylesheet imports in [main.tsx](src/main.tsx) before changing layout. Exercise `api-room-layout`, `api-sheet-swipe`, `api-text-scaling` and `interaction-states`.

## From the client to D1

[guest-session.ts](src/guest-session.ts) owns guest-scoped keys and rejects late results across recovery, abort or identity changes. [api.ts](src/api.ts) owns the HTTP transport, response validation and `ApiError`. [RealRoom](src/real-app.tsx) uses `olderRoomSnapshot` and [sameRoomViewer](src/api.ts) to avoid applying stale receipts or sharing history across memberships.

[Local](wrangler.jsonc) and [staging](wrangler.staging.example.jsonc) send API requests to [worker/index.ts](worker/index.ts). [Public](wrangler.public.example.jsonc) runs [worker/public.ts](worker/public.ts) first. It handles transport headers, assets and localized `/join` previews, then delegates API requests and scheduled events. See [public entry tests](worker/public.test.ts) and the [localized invitation smoke check](test/README.md#build-and-smoke).

In the table, paths are relative to `/api`. `R` stands for `/rooms/:id`. Follow each handler through [request guards](worker/http-security.ts) and [session resolution](worker/guest-http.ts) to the store. Check renewal per caller. A status read, an explicit activity and an admission write have different effects.

| Routes | Handler → storage | Proof |
| --- | --- | --- |
| `GET /health` and unknown paths | [dispatch](worker/index.ts) returns health, method errors or 404. | [Worker](worker/index.test.ts) |
| `GET/POST/DELETE /session`, `GET /session/status`, `POST/DELETE /recovery`, `POST /recovery/redeem` | [guest-http](worker/guest-http.ts) → [guest-store](worker/guest-store.ts) and [session rotation](worker/session-rotation.ts) | [Identity](test/identity/run.mjs) |
| `GET/POST/DELETE /profile-access`, `POST /profile-access/preview` and `/profile-access/redeem`, `GET /profile-access/status` | Same guest handler and store. [Access rules](domain/profile-access.ts) define purposes and receivers. | [Profile access](test/identity/profile-access.mjs) |
| `GET/POST /rooms`, `GET /rooms/:id`, `GET /rooms/availability`, `/rooms/allowance` and `/rooms/former` | [room-http](worker/room-http.ts) dispatches [Create](worker/rooms/create-room.http.ts). [Create storage](worker/rooms/create-room.store.ts) owns the write and both limit reads. [Room storage](worker/room-store.ts) owns membership reads and session checks. Room and expense responses share [room views](worker/rooms/room-views.ts). Availability precedes authentication. Former rooms come from [calculation-store](worker/calculation-store.ts). | [Rooms](test/identity/rooms.mjs), [capacity](test/identity/capacity.mjs) |
| `POST /invitations/preview`, `/invitations/join`, `/invitations/restore`, `GET R/invitation`, `POST R/profile-invitation` | Room handler and store → [code throttling](worker/room-code-rate-limit.ts) and [preview policy](domain/invitation-preview.ts) | [Invitations](test/visual/api-invitation-preview.playwright.js) |
| `POST R/participants`, `R/membership`, `R/remove-profile`, `R/rename-profile`, `R/rename` and `GET/POST R/delete` | Room handler and store. Delete can return 202 while [cleanup](worker/room-cleanup.ts) is pending. | [Lifecycle](test/identity/lifecycle.mjs) |
| `GET/POST R/expenses` and `GET/PATCH/DELETE R/expenses/:id` | [expense-http](worker/expense-http.ts) → [creation and replay](worker/expenses/create-expense.store.ts) for POST, [expense-store](worker/expense-store.ts) for reads, edits and deletes. `activeExpenseSnapshot` batches the active list with room details and optional history and personal data. | [Expenses](test/identity/expenses.mjs), [history reuse](src/history-cache.test.ts) |
| `GET/POST R/settlements`, `GET R/settlements/pending`, `POST R/settlements/preview` and `GET R/settlements/:id` | [settlement-http](worker/settlement-http.ts) → [settlement-store](worker/settlement-store.ts). Preview is a read. Finalization rechecks selection and organizer authority after the first batch. | [Settlements](test/identity/settlements.mjs), [race](test/identity/settlement-roster-race.mjs) |
| `GET R/calculations` | [calculation-http](worker/calculation-http.ts) → [calculation-store](worker/calculation-store.ts) and [allocation](domain/settlement.ts). Former members retain scoped reads. `balances`, `summary`, `personal`, `payments` and `payment-history` return 410. | [Calculator](test/identity/calculator.mjs) |

The client methods `revokeAccess`, `pendingSettlement` and `settlementRounds` currently have only [contract-test callers](src/api.test.ts). Their Worker routes remain externally callable. The [guest handler](worker/guest-http.ts) also calls a separate `revokeAccess` store function.

### Create a room

1. [EntryForm](src/rooms/EntryForm.tsx) locks submission synchronously. Follow `CreateRoomForm.submit` for the organizer, [room name](domain/room-names.ts) and [currency](domain/room-currency.ts). The live form supplies `newRoomLabel`. The [preview](src/App.tsx) uses the participant display name rules and creates a local room. [Test both forms](test/visual/api-room-create-names.playwright.js).
2. `handleCreate` in [CreateRoom](src/rooms/create/CreateRoom.tsx) checks the session and checks [memberships](src/rooms/memberships.ts) for an open room the guest owns. [createRoom](src/rooms/api/create-room.ts) sends the room name, display name and currency. Its [receipt checks](src/rooms/api/create-room.test.ts) require a valid invitation, membership and matching currency. A missing currency only matches UAH.
3. [handleRoom](worker/room-http.ts) verifies the session and expected guest. Only a successful admission returns a rotated cookie. [handleCreateRoom](worker/rooms/create-room.http.ts) checks the exact fields, defaults an omitted currency to UAH and maps the receipt or limit response. [createRoom](worker/rooms/create-room.store.ts) checks the session and shared capacity inside the insert, before the [personal cooldown trigger](migrations/0031_local_beta_room_creation_cooldown.sql). Room, organizer and invitation commit as one D1 batch. [withRoomCode](worker/room-store.ts) retries join-code collisions for both creation and older invitations.
   The HTTP action returns 201 for `created` and 409 for `owner_conflict` without another read. The [owner trigger](migrations/0016_room_capacity.sql) and [legacy unique index](migrations/0012_room_lifecycle.sql) both signal that conflict. For `personal_limit` it reads the guest’s allowance. For `not_inserted` it checks session liveness before reading shared capacity. An expired session gives 401. A [limit that resets during the read](test/identity/room-sync.test.ts) keeps its 429 code with `Retry-After: 0`.
   When both limits apply, [POST](test/identity/capacity.mjs) reports the shared budget and UTC reset. The [landing page](test/visual/api-beta-room-daily-creation.playwright.js) shows both clocks and labels the disabled button with the personal limit.
4. [Going back](test/visual/api-room-entry-network.playwright.js) as the same guest before success still refreshes rooms, allowance and shared availability. Only navigation depends on the original screen. [Verifying another guest](src/guest-session.test.ts) removes the previous guest’s queries. The [scoped write](src/guest-session.ts) then rejects the late response before success handling. [Browser races](test/visual/api-membership-refresh-race.playwright.js) cover the switch and double submit.
5. After a lost response or [missing currency on an EUR receipt](test/visual/api-room-currency.playwright.js), [useEntryReconciliation](src/rooms/use-entry-reconciliation.tsx) shares the membership reread with Join. It cancels an older read before checking the list. [retryGuestRead](src/guest-session.ts) retries a 503 once. If that also fails, creation stays blocked. The manual check fetches the list again without repeating the POST.

### Add an expense

1. [ExpenseForm](src/expenses.tsx) validates the draft. In [LiveExpenseEditor](src/live-expenses.tsx), follow `writeExpense` through the synchronous lock to `prepareWrite`. Only Create assigns a fresh `operationId`. It saves the draft, opening participant and membership version, and current roster version before dispatch. Retry carries the original attempt. Edit and Delete use the reviewed revision.
2. [createExpense](src/expenses/api/create-expense.ts) sends the saved input as the body and its `operationId` as the [v5](domain/financial-protocol.ts) `Idempotency-Key`. Retry reuses both. A separate purchase gets a new ID. [Expense HTTP](worker/expense-http.ts) selects v5 for POST. [readFinancialIntent](worker/financial-intent.ts) requires the expected guest and both versions before reading the body. For v4 edits, deletes and settlements, both headers may be absent only when the membership version is zero and the room has no recorded lifecycle change. See the [refusal cases](test/identity/expenses.mjs). The guarded [insert](worker/expenses/create-expense.store.ts) and its triggers commit before the optional overview read. [0041](migrations/0041_expense_operations.sql) enforces uniqueness per room and creator.
3. [handleCreateExpense](worker/expense-http.ts) returns 201 for a new row. If the insert writes nothing, [createExpense](worker/expenses/create-expense.store.ts) rechecks access while looking up the key. Even after room closure, an authorized replay can return 200 with the current expense. A new purchase gets 409 in a closed room. The creation handler returns the room to [dispatch](worker/index.ts) for a new purchase and `roomToNotify: null` for a replay. Check [both completion orders](test/identity/room-sync.test.ts) and [rollback on a failed reference write](test/identity/expenses.mjs).
4. Create room can recover by reading memberships. Identical expenses can be separate purchases, so the guest and room own the pending attempt across editor remounts. [`attemptAfterFailure`](src/expense-attempt.ts) decides what survives. A validation refusal can clear a first attempt. The same refusal on retry leaves the earlier commit uncertain. A roster conflict on retry leaves only a warning. Compare the [failure cases](src/expense-attempt.test.ts) and [two identical purchases](test/realtime/expense-recovery.mjs).
5. [Receipt checks](src/expenses/api/create-expense.test.ts) bind the expense to the room, creator and new allocation policy. A replay can return an edited or settled expense. [expenseMutation](src/api.ts) decodes the optional overview separately. A valid receipt resolves the purchase before the list refresh. A missing overview keeps Save busy during a [follow-up read](test/realtime/expense-reload.mjs). An explicit `overview: null` gives the user a [read-only retry](test/visual/api-expense-optimization.playwright.js).

## Realtime and scheduled work

- [Room sync](worker/room-sync.ts) handles `GET /api/rooms/:id/live` before regular dispatch. It validates the WebSocket origin and guest, then connects to the per-room Durable Object. [Subscriber checks](worker/room-sync-store.ts) reauthorize without renewal. Fan-out precedes checkpointing. After loading the checkpoint, the alarm rearms before D1 reconciliation so it can repair missed signals. See [Worker](worker/room-sync.test.ts), [D1](test/identity/room-sync.test.ts) and [socket tests](test/realtime/api.mjs).
- [Expense actions](worker/expense-http.ts) choose the room to signal alongside the receipt. New purchases, applied edits, accepted no-op edits and deletes call [notifyRoom](worker/room-sync.ts). Replays, reads and refusals skip the signal. An unchanged revision produces no `changed` event. Other room and settlement routes use `notifyRoomAfterResponse`. Join and restore take the room ID from the receipt. Notification failure cannot undo a write. Follow [the client controller](src/room-sync.ts) → [refreshRoomViews](src/use-room-sync.tsx) → [activity](src/room-activity.ts). Exercise `api-sync-recovery`.
- Every five minutes [scheduled](worker/index.ts) awaits [room cleanup](worker/room-cleanup.ts), then [credential cleanup](worker/credential-cleanup.ts) and [orphan cleanup](worker/guest-cleanup.ts). A room cleanup exception stops this run. The latter two failures are caught separately. See the [retention runs](test/README.md#identity-and-local-d1) and [expiry policy](worker/retention-policy.ts).

## Changing dependencies

`npm run lint` checks the Rules of Hooks and effect dependencies in `src/rooms/`, `App.tsx`, `participants.tsx`, `real-app.tsx` and `live-expenses.tsx`. Extend the [file list](eslint.config.js) as you extract or change React modules. Check what should restart each effect before adding dependencies.

Keep the client in `src/`, the Worker in `worker/` and pure shared rules in `domain/`. Both runtimes can import domain code. A feature should call a sibling through its public interface. Keep request effects with the feature and pass props or children to shared UI.

[Dependency tests](scripts/dependencies.test.mjs) check relative TypeScript imports, re-exports and literal dynamic imports. Remove the corresponding test entries when breaking these cycles.

| Existing cycle | What to separate |
| --- | --- |
| [ui](src/ui.tsx) ↔ [notifications](src/notifications.tsx) | Both directions load at runtime. `Sheet` registers with notifications, which imports `Icon`. |
| [real-app](src/real-app.tsx) ↔ [recovery](src/recovery.tsx) | Recovery imports `ReportFailure` as a type only. |
| [expense-store](worker/expense-store.ts) ↔ [settlement-store](worker/settlement-store.ts) | Expenses use round queries and projections. Settlements import only the `ExpenseRow` type from expenses. |

The live entry loads [demo.ts](src/demo.ts) through shared formatting, people and art imports even though [App.tsx](src/App.tsx) is lazy. Check the built entry as well as the import graph when separating these paths.

## Test discovery

| Check | What it tells you |
| --- | --- |
| `npx vitest list --filesOnly` | Lists unit and contract tests. [Vitest config](vitest.config.ts) keeps the [default exclusions](https://vitest.dev/config/exclude) and skips `.wrangler` directories at any depth, including old checkouts. |
| `npm test` | Runs those suites, including [offline discovery checks](scripts/discovery.test.mjs). To add a suite, put a `.test.ts` or `.test.mjs` file next to the code it covers. |
| `npx tsc --noEmit -p tsconfig.worker.json --listFilesOnly` | Lists the Worker project inputs. Look for `test/identity/worker.ts`, `test/realtime/worker.ts` and `test/realtime/lifecycle-worker.ts`. |
| `npm run typecheck` | Checks the [client](tsconfig.json) and [Worker](tsconfig.worker.json) projects. Listing inputs alone skips type diagnostics. |

## Worker fixtures and browser runs

The [test guide](test/README.md) maps each runner to its build, inputs, fixtures and cleanup. These checks run separately from Vitest. On Node 22.13–22.17 add `--experimental-strip-types` after `node` in every command below. Both the scripts and their helpers can import TypeScript. For example, run `node --experimental-strip-types test/realtime/draft-roster.mjs`.

- **Identity and local D1** — Check the [ports and modes](test/README.md#identity-and-local-d1) before starting [the identity Worker](test/identity/worker.ts). Run `node test/identity/run.mjs`, then separate invocations with `--credential-cleanup-only`, `--guest-retention-only` or `--legacy-upgrade-only`.
- **Settlement race** — `node test/identity/settlement-roster-race.mjs` bundles [the application Worker](worker/index.ts) with a local barrier at the [selection read](worker/settlement-store.ts). A stale roster must hide the selected row. A later write refusal can return the same conflict, so the [test](test/identity/settlement-roster-race.mjs) checks both the row count and the response.
- **Realtime** — `node test/realtime/api.mjs` drives [runtime.mjs](test/realtime/runtime.mjs), which bundles [the realtime Worker](test/realtime/worker.ts) with local D1 and SQLite Durable Objects. See [realtime runs](test/README.md#realtime) for browser variants and [historical probes](test/README.md#historical-probes) for the separate lifecycle Worker.
- **Browser** — Build the normal client with `npm run build`. Set `SPLITPARTY_PLAYWRIGHT_PACKAGE` to an installed Playwright package directory with Chromium available. Run `node test/visual/run.mjs api-settlement-conflicts` for one scenario or omit the name for all [visual scenarios](test/visual). Run `node test/realtime/draft-roster.mjs` separately for the [embedded picker fixture](test/realtime/expense-picker-component.mjs). Its esbuild imports are strings, so check them when moving components.
