# SplitParty working agreements

- Read [architecture](docs/ARCHITECTURE.md) and [release checks](docs/RELEASE.md). Inspect the relevant contracts and existing behavior before changing it.
- Validate requests at trust boundaries and authorize operations on the server. Store money in integer minor units and preserve deterministic calculations and immutable settlement history.
- Preserve existing product behavior outside the agreed scope. Keep interfaces accessible and mobile-first.
- Test affected flows with local or disposable resources. Report hosted CI for the exact reviewed commit.
- Follow the agreed issue and PR workflow. Merge only after an independent approval for the exact head, required CI, and owner authorization under the agreed scope. Ship through a PR and preserve external review evidence.
- Keep deploys, remote migrations and live operations separately authorized. Never commit credentials or live user data.
