# SplitParty

SplitParty is a web app for sharing expenses with friends. Create a room, invite people and add expenses to see who owes whom. It uses React, TypeScript and Cloudflare Workers with D1 and Durable Objects.

## Run locally

Use Node.js 22.13+ on the 22.x line or Node.js 24.x.

```sh
npm ci
npx wrangler d1 migrations apply DB --local
npm run dev
```

Open http://127.0.0.1:5173/ or try the demo at `/#preview`. To use room and guest flows over local HTTP, add `ALLOW_LOCAL_HTTP=true` to an ignored `.dev.vars` file before starting Vite.

If Windows blocks the native Worker runtime, use Docker Desktop in Linux-container mode with the same `.dev.vars` file.

```sh
docker compose run --rm --no-deps app sh -ec 'npm ci && npx wrangler d1 migrations apply DB --local'
docker compose up -d app
```

Run `npm run typecheck`, `npm run lint`, `npm test` and `npm run build` before a change. CI also checks the Worker HTTP routes and the API against local D1. Third-party font licenses are in [public/licenses](public/licenses).
