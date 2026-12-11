# Data retention

Access checks and physical deletion run on different clocks. An expired or deleted room becomes inaccessible first. Scheduled cleanup subsequently removes records in bounded slices. Backlog, errors and interruptions can delay physical deletion, so there is no fixed physical deletion deadline.

| Data in live D1 | Validity or operational lifetime | Removal and dependencies |
| --- | --- | --- |
| `rooms`, `room_invitations` | A room is live for 24 hours from creation or until earlier deletion. Its ordinary invite token and code only admit new people while the room is inviting. | Existing room cleanup starts at expiry or deletion. A successful manual purge may complete inside the delete request, with cron available to resume a partial purge. |
| `participants` | Membership, chosen names and finalized-room profile invites belong to the room. An invite requires a live room and an eligible unclaimed profile, becomes unusable when used, and remains subject to permission checks. | Deleted with the room. Historical financial references can keep a profile in the room until then. |
| `expenses`, `expense_participant_refs`, `settlement_rounds`, `settlement_audit`, `calculation_versions`, `room_lifecycle_audit`, `room_cleanup` | Expense and settlement history, participant references, version counters, room audit and purge progress. Available only under the relevant room and guest authorization rules. | Removed in dependency order by existing bounded room cleanup. Guest cleanup also checks audit and settlement guest references. |
| `guest_sessions`, `guest_session_rotations` | Each new credential expires after 48 hours without qualifying activity or at seven days absolute. Passive checks and reconnects do not renew it. Eligible explicit activity and room admission can replace the credential while retaining the guest. | The credential cursor deletes expired or revoked sessions after at least 24 hours. The rotation marker holds hashes and a random salt, and is removed with its predecessor. |
| `recovery_tokens` | Legacy recovery links are single-use and revocable, with a 48-hour maximum. Current connect and transfer links have a 60-second effective deadline. Existing consumption, replacement and cooldown checks remain. | Eligible 24 hours after the effective terminal event. Remaining rows, including those in grace, protect their guest. |
| `guests`, `orphan_guest_candidates` | Opaque guest identifiers and the time a scan first observed a guest without references. No idle timer deletes a guest with retained room, credential, quota, hold or audit data. | A guest is eligible after 24 hours of observed orphan status. Deletion rechecks all eight business foreign keys atomically. Only the observation marker cascades. |
| `room_creator_cooldowns`, `foreign_room_holds`, `room_creation_days` | Personal creation cooldown and departure hold expire at their stored deadlines. The shared counters record successful creations for the current and previous UTC day. Early deletion does not refund quota. | Existing bounded cron removes expired cooldowns and holds, and counters older than the previous UTC day. Cooldown and hold rows protect their guest until removed. |
| `room_code_rate_limits` | Request counts in statically bounded hashed buckets plus one aggregate bucket. No guest identifier is stored. | Minute windows are overwritten on reuse. Bounded storage does not need a periodic deletion scan. |
| `credential_cleanup_cursor`, `guest_cleanup_cursor`, `guest_retention_cutover`, `d1_migrations`, `sqlite_sequence` | Operational scan progress, one cutover timestamp, and migration/SQLite bookkeeping. | Used by the current schema. These contain no guest profile fields. |

## Before and after

| Policy | Previous Worker | Retention Worker |
| --- | --- | --- |
| Room access | 24 hours or earlier deletion | Same |
| Session idle / absolute | 30 / 90 days | 48 hours / seven days per credential |
| Legacy / modern profile access links | 90 days / 60 seconds | 48 hours / 60 seconds |
| Physical cleanup | Room purge and 24-hour credential grace, both bounded | Same with effective expiry, plus a bounded orphan sweep after 24 hours of observed orphan status |
| Provider history | Subject to provider settings | Same |

The prior Worker can continue running once migration 0040 has been applied. The new Worker caps legacy 90-day credentials at the earlier of their existing expiry and 48 hours after the migration timestamp. It preserves an existing earlier expiry and does not restore access to a session that has already expired. For a still-valid legacy credential or a credential within 24 hours plus 60 seconds of its absolute deadline, room admission can replace it before the room write. The source and its replacement represent one device, and retries through the active source recover the same replacement. The source has its own original effective deadline and cannot be extended again.

Before applying the production migration, check the deployed duration overrides and whether any currently live room depends on a credential whose original deadline falls before the room expires. A guest returning after that original deadline needs an existing valid recovery path. After enforcement begins, prefer a retention-aware rollback or roll forward. An older Worker would still accept legacy rows according to their old deadlines while those rows remain in D1.

## Browser and infrastructure

- RoomSync keeps connection bindings and a revision checkpoint. It checks room access and effective session expiry on the server, closes invalid connections, and deletes its checkpoint when the room is retired or there are no valid connections. Refetch and reconnect do not renew credentials.
- The application stores the session in an HTTP-only cookie. TanStack Query holds room and financial data in memory, scoped to the current guest. Room-specific review markers in session storage contain a flag and scoped identifiers for reconciling uncertain writes across reloads. They last only for the browser tab or until removed by reconciliation. Language preference is saved separately in local storage. Private API responses use `Cache-Control: no-store`.
- Live D1 deletion does not immediately erase provider-managed history. Time Travel can retain recoverable versions for up to seven days on Workers Free. Worker logs follow account settings. The public configuration disables invocation logs and traces and redacts query strings. The retention cron reports aggregate counts or a generic failure and does not log credentials or record contents. [Cloudflare D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)

## Reproduce locally

Run `node test/identity/run.mjs --guest-retention-only` and `node test/identity/run.mjs --credential-cleanup-only` on disposable, freshly migrated D1. The suites print D1 rows read and written and query plans for the bounded scans. They do not measure production CPU, hosted cron behavior, or actual provider backup retention.

In the 257-orphan local fixture, the new sweep peaked at 157 reads and 33 writes per invocation (16 direct guest deletes plus candidate removal and cursor progress). At the observed peak for every five-minute tick, that is 45,216 reads and 9,504 writes per day for the new sweep. The separate credential fixture peaked at 202 reads and 66 writes. These are fixture measurements, excluding room cleanup and HTTP traffic, and the projection is not a measured daily cost. Query plans used integer rowid ranges for both cursors and indexed foreign-key checks.
