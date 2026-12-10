# Architecture

- **Client** — React and Vite render the room, expenses, guest flows and settlement UI. TanStack Query manages server state. The base app supports local and production Worker runtimes.
- **Worker** — `worker/index.ts` serves the API. `worker/public.ts` wraps it for `workers.dev` with HTTPS redirects, HSTS and static asset handling. Server requests enforce guest identity, room membership and write permissions.
- **Storage** — Cloudflare D1 holds rooms, participants, expenses and finalized calculations. Ordered migrations under `migrations/` support a fresh database. Existing rooms default to UAH when applying migration 0038.
- **Synchronization** — The RoomSync Durable Object delivers invalidation signals. Clients retrieve authorized state from the Worker and recover after missed messages or reconnect. D1 is the source of truth.
- **Settlement** — The shared domain works with integer minor units and stores a room currency. Financial protocol v4 keeps legacy clients from misinterpreting amounts. Finalized results preserve the recorded settlement history.
- **Installation and sharing** — The static manifest provides install metadata and Android maskable icons. A configured HTTPS origin adds absolute social-preview metadata using a generic image.
