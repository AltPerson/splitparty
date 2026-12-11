# SplitParty working agreements

- Read the [README](README.md) and inspect the relevant contracts and existing behavior before changing it.
- The default branch `main` is the public showcase. Application code, PRs, required CI and production releases use the protected `master` branch.
- Validate requests at trust boundaries and authorize operations on the server. Store money in integer minor units and preserve deterministic calculations and immutable settlement history.
- Preserve existing product behavior outside the agreed scope. Keep interfaces accessible and mobile-first.
- Test affected flows with local or disposable resources. Report hosted CI for the exact reviewed commit.
- Follow the agreed issue and PR workflow. Merge only after an independent approval for the exact head, required CI, and owner authorization under the agreed scope. Ship through a PR and preserve external review evidence.
- Explicitly close the linked GitHub Issue after exact-head approval, the gated merge into `master`, required post-merge CI, and relevant production acceptance. Post the PR, merge SHA, hosted CI, applicable deployment or migration verification, and any NOT TESTED caveats on the Issue. Keep it open and explain any unmet acceptance gate. GitHub closing keywords do not close Issues on merges into the non-default `master` branch.
- Keep deploys, remote migrations and live operations separately authorized. Never commit credentials or live user data.
- Record independent production approval as a GitHub pull request review from the owner's account before merging, with `REVIEW_VERDICT: APPROVED`, `HEAD_SHA: <full commit SHA>` and `BLOCKERS: 0`. The production job verifies this record against the merged PR. The reviewer and owner remain responsible for the review's independence.
- Production migrations run before Worker deployment when `PRODUCTION_MIGRATIONS_ENABLED=true`. Append new SQL files and review compatibility with the previous live Worker and rollback version. Automatic migration is authorized only for the existing `splitparty-public` D1. A failed migration or schema mismatch blocks Worker deployment.
