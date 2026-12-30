# 0004 — Dependency and upgrade policy

**Status:** Accepted — 2026-12-06 (same policy as the reference repository of the suite)

## Context

Backstage packages move together and must match the release pinned in `backstage.json`
([Keeping Backstage updated](https://backstage.io/docs/getting-started/keeping-backstage-updated)).

## Decision

- `@backstage/*` packages are upgraded only with `yarn backstage-cli versions:bump` (the monthly draft PR of
  `.github/workflows/backstage-bump.yml`, or a manual run); Dependabot ignores them (`.github/dependabot.yml`).
- Other npm packages: the weekly grouped Dependabot PR (minor and patch), majors one by one, security PRs at once.
- A new dependency is an operator confirmation (ESSENTIALS.md) and is named in the PR.
- `.yarnrc.yml` sets the minimal age gate on new versions (`npmMinimalAgeGate`): 0 until the first live version at the
  first adopter (`docs/DECISIONS.md` › `deps.age-gate`).
- Before a release, `bash scripts/local-check.sh` in full mode runs `yarn npm audit` (development dependencies included,
  LOW and above, minus the dated exceptions of `scripts/yarn-audit.sh`; suite rule G5 as amended on 2026-12-09,
  `docs/DECISIONS.md` › `deps.audit`).

## Consequences

A vulnerability fixed only by a newer Backstage release waits for the bump; its issue says so.
