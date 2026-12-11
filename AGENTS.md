# SplitParty working agreements

- Read the [README](README.md) and inspect the relevant contracts and existing behavior before changing it.
- The default branch `main` is the public showcase. Application code, PRs, required CI and production releases use the protected `master` branch.
- Validate requests at trust boundaries and authorize operations on the server. Store money in integer minor units and preserve deterministic calculations and immutable settlement history.
- Preserve existing product behavior outside the agreed scope. Keep interfaces accessible and mobile-first.
- Test affected flows with local or disposable resources. Report hosted CI for the exact reviewed commit.
- Follow the agreed issue and PR workflow. Merge within the approved scope once independent review approves the exact PR head and required CI passes. No separate merge confirmation is needed at that point. Ship through a PR and preserve external review evidence.
- Explicitly close the linked GitHub Issue after exact-head approval, the gated merge into `master`, required post-merge CI, and relevant production acceptance. Post the PR, merge SHA, hosted CI, applicable deployment or migration verification, and any NOT TESTED caveats on the Issue. Keep it open and explain any unmet acceptance gate. GitHub closing keywords do not close Issues on merges into the non-default `master` branch.
- Keep deploys, remote migrations and live operations separately authorized. Never commit credentials or live user data.
- Record the independent review on the PR, with the exact commit and any blockers where practical. Review is a collaboration requirement. Production CI/CD has no dependency on review text or review state.
- Production migrations run before Worker deployment when `PRODUCTION_MIGRATIONS_ENABLED=true`. Append new SQL files and review compatibility with the previous live Worker and rollback version. Automatic migration is authorized only for the existing `splitparty-public` D1. A failed migration or schema mismatch blocks Worker deployment.
