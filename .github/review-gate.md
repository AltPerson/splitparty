# Review gate rollout

`review-gate` evaluates GitHub PR reviews on open, reopen, synchronize, and review submission, edit, or dismissal. It compares the event's PR head and base with the current API response and runs the checker from the base commit. An approval must be submitted from the repository owner's account, match the exact head, and be unedited. Changes requested and newer blocked reviews prevent a pass. The production check keeps its pre-merge timestamp boundary and existing approval semantics.

The first PR introducing the gate cannot find the checker on its base branch. Its optional gate should fail with an initialization message. Review and merge that PR under the existing rules. Keep `quality` required. See [Issue #22](https://github.com/AltPerson/splitparty/issues/22).

Before making `review-gate` required, use a disposable PR into `master` and record the PR head, test merge SHA, and check run URL for each transition:

1. Open without review. Expect `review-gate` to fail, with green `quality`.
2. Submit a legitimate structured COMMENTED review for the current head. Expect the same check to turn green without a push.
3. Push a new head. Expect the gate to fail. Approve that head to restore success.
4. Submit a newer veto, edit the approval, or dismiss it. Expect the gate to fail. Submit a new approval to restore success. Leave the test PR unmerged.

Confirm that the Ruleset evaluates the native check on the appropriate PR commit and that revoked evidence removes the eligible success. GitHub Actions updates on review events asynchronously, so a prior successful check may be visible while reevaluation is queued. The production guard provides a second check before deployment.

The checker runs from a trusted commit with read-only access, but GitHub may use workflow YAML from the proposed PR merge. A required check name and the GitHub Actions source alone do not establish that an untrusted contributor cannot redefine the job. Treat workflow integrity and stale-status behavior as rollout gates. If the test cannot establish the required trust or attachment, leave the Ruleset alone and review a trusted enforcement alternative before activation.
