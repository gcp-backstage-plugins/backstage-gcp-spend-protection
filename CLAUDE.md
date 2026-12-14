# CLAUDE.md

Instructions for coding agents (Claude Code reads this file; other agents read `AGENTS.md`). Product details: [README.md](README.md).

<!-- harness:begin harness -->
## Shared harness: Belayline 0.10.1

This block is managed by `scripts/harness-sync.sh`, which lives in the [Belayline](https://github.com/francoisgn/belayline-agentic-harness) harness repository, not in this repository: do not edit it here (propose changes in the harness). To update: skill `/harness-update`, or, from the root of this repository, clone the harness at the wanted tag next to it (`git clone --depth 1 --branch vX.Y.Z https://github.com/francoisgn/belayline-agentic-harness.git ../belayline`) then run `../belayline/scripts/harness-sync.sh --target .` (`.harness/docs/ADOPTION.md` §Updates).

**Precedence**: the project rules win over the harness. The project records each deviation from the harness, with its reason, in the "Harness overrides" section of its `AGENTS.md`; its settings go in `.harness/config.json`; everything outside this block belongs to the project. Order on a conflict: "Harness overrides" section, then the rest of the project rules (`AGENTS.md`, `CLAUDE.md`), then `.harness/config.json`, then `.harness/docs/`. Report an unresolved conflict in an issue of the project.

@.harness/docs/ESSENTIALS.md

Read as the task requires (not loaded by default): method `.harness/docs/METHODOLOGY.md`, conventions `.harness/docs/CONVENTIONS.md`, lessons `.harness/docs/LESSONS.md` (self-review before every PR), reviews `.harness/docs/REVIEW-ROUNDS.md`, orchestration and model choice `.harness/docs/ORCHESTRATION.md`, branches and releases `.harness/docs/BRANCHING-RELEASE.md`, CI budget and security `.harness/docs/CI-BUDGET.md`, project README `.harness/docs/README-STANDARD.md`, Mac handoff `.harness/docs/MAC-HANDOFF.md`.
Skills: `/intent`, `/lot-start`, `/lot-finish`, `/local-check`, `/review-round`, `/feedback-triage`, `/lessons-check`, `/readme-update`, `/status-report`, `/compliance-review`, `/lesson-propose`, `/harness-update`.
<!-- harness:end harness -->

## The project
Apache-2.0 Backstage plugin for self-service FinOps budgets, pacing and fast-growth alerts, and reversible spend caps
on Google Cloud projects, part of the GCP plugin suite for Backstage
([SUITE.md](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/HEAD/docs/suite/SUITE.md)). Four packages
(ADR 0001, yarn workspace `plugins/*`): `plugins/gcp-spend-protection` (frontend, new frontend system),
`plugins/gcp-spend-protection-backend` (New Backend System, PostgreSQL), `plugins/gcp-spend-protection-common`
(isomorphic contracts and pure engines) and `plugins/gcp-spend-protection-node` (enforcement and notification
extension points). Depends on gcp-core (project scoping, BigQuery reader, ITSM, GitOps, `shadowWrite()`). Intent:
`docs/spec/gcp-spend-protection-spec.md`. Public contract for adopters: `templates/`, `HOW_TO_INTEGRATE.md`,
`docs/iam-permissions.md`. Status: pre-alpha, built in lots (`docs/LOTS.md`).

## Build and tests
- `bash scripts/local-check.sh` (`--quick` for changed paths): replays `.github/workflows/ci.yml` (markdownlint,
  actionlint, JSON validity, README check, diagrams, genericity guard and its tests, harness docs checks, then the
  Node workspace). A missing tool gives INCOMPLETE, never green.
- Node `^24.15.0 || ^26.13.0`; from the root:
  `yarn install --immutable && yarn tsc && yarn lint && yarn test --coverage && yarn build && yarn check:generated`.
  `yarn test` must report more than 0 tests. Per package: `yarn workspace <name> test|lint|build`.
- Database tests run against a real PostgreSQL 16 (SUITE.md §3, never SQLite): set `SPEND_TEST_PG_URL`
  (CONTRIBUTING.md shows a throwaway local cluster); CI starts a service container.
- Backstage release in `backstage.json` (1.57.4); upgrades with `yarn backstage-cli versions:bump` (ADR 0004).

## Project conventions
- Genericity (`docs/DECISIONS.md` › `repo.genericity`): no company-specific value; everything is configuration.
- English everywhere. Zod on every API payload; errors `{ error: { code, message, details? } }`.
- Engines are pure (clock passed in), test-first, coverage ≥ 80 %.
- Every external write through `shadowWrite()`, shadow mode by default, never unlink billing.
- A change to a template, a config key, a permission or a route updates `HOW_TO_INTEGRATE.md`,
  `templates/app-config.example.yaml` and `docs/iam-permissions.md` in the same PR.

## Branches and CI
Model B: a single integration and default branch, `master`, protected. Branches `<type>/<short-name>` with type in
lot, fix, feat, chore, docs. CI: `.github/workflows/ci.yml` (project checks, nothing on a draft) and
`.github/workflows/harness.yml` (labels, hygiene, settings, docs, security).

## Project-specific labels
In `.github/labels.local.json`: `area: frontend`, `area: backend`, `area: engines`, `area: templates`, `area: docs`,
`area: ci` (one per issue at triage) and `fork-change` (reports from forks).
