<div align="center">
  <img src="public/brand/splitparty-logo.svg" width="280" alt="SplitParty">
</div>

## About the project

SplitParty helps friends split shared expenses. Create a room, invite your friends, add expenses and see who owes whom. The app supports Ukrainian and English, four room currencies (UAH, EUR, USD and PLN), and installation as a PWA.

### Built with

React · TypeScript · Vite · TanStack Query · Cloudflare Workers, D1 and Durable Objects

## Screenshots 📸

<h3 align="center">Home page</h3>
<div align="center">
  <img src="docs/images/home.jpg" width="760" alt="SplitParty home page with room creation and joining">
</div>

<h3 align="center">Room on mobile</h3>
<div align="center">
  <img src="docs/images/room.jpg" width="380" alt="SplitParty demo room showing shared expenses on mobile">
</div>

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

Run `npm run typecheck`, `npm run lint`, `npm test` and `npm run build` before a change. See [architecture](docs/ARCHITECTURE.md) and [testing and release](docs/RELEASE.md) for details. Third-party font licenses are in [public/licenses](public/licenses).
