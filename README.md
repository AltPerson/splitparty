# SplitParty

SplitParty is a web app for sharing expenses with friends. Create a room, invite people and add expenses to see who owes whom. It uses React, TypeScript and Cloudflare Workers with D1 and Durable Objects.

## Run locally

Use Node.js 26.15.0 to match [CI](.github/workflows/ci.yml) and [Docker Compose](compose.yaml). With nvm on macOS or Linux, run `nvm install` in the repository root to use [`.nvmrc`](.nvmrc). See [`engines.node`](package.json) for other supported versions.

With NVM for Windows, run `nvm install 26.15.0` once. Run the following from the repository root to select that version for the current PowerShell session.

```powershell
$env:Path = "$env:NVM_HOME\v$((Get-Content .nvmrc -Raw).Trim());$env:Path"
```

```sh
npm ci
npx wrangler d1 migrations apply DB --local
npm run dev
```

Open http://127.0.0.1:5173/. To use room and guest flows over local HTTP, add `ALLOW_LOCAL_HTTP=true` to an ignored `.dev.vars` file before starting Vite.

If Windows blocks the native Worker runtime, use Docker Desktop in Linux-container mode with the same `.dev.vars` file.

```sh
docker compose run --rm --no-deps app sh -ec 'npm ci && npx wrangler d1 migrations apply DB --local'
docker compose up -d app
```

Run `npm run typecheck`, `npm run lint`, `npm test` and `npm run build` before a change. CI also checks the Worker HTTP routes and the API against local D1.

See the [contributor map](CONTRIBUTING.md) for code ownership and test discovery. The [test guide](test/README.md) covers Worker fixtures, browser scenarios and native desktop checks.

## License

The [MIT License](LICENSE) applies to SplitParty's application source code and its software documentation.

- Artwork in `src/assets/art/` and brand assets in `public/brand/` are excluded from the MIT grant. Their reuse terms have not been verified.
- The Baloo 2 and Inter fonts in `src/assets/type/` retain the SIL Open Font License 1.1. [Baloo 2 notice](public/licenses/baloo-2-OFL.txt) · [Inter notice](public/licenses/inter-OFL.txt).
- Third-party dependencies retain their own licenses.
