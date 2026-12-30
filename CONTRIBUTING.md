# Contributing

Humans and coding agents follow the same path. The agents' rules are in [AGENTS.md](AGENTS.md) /
[CLAUDE.md](CLAUDE.md); this file is the way in for everyone. The suite contract is
[SUITE.md](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/HEAD/docs/suite/SUITE.md).

## In short

1. **An issue first**: look for a duplicate, then describe the intent (user story, error behaviours, acceptance
   criteria, **test plan (TDD)**, definition of done). A small fix can do without one (`Direct-PR: <reason>`).
2. **Claim the issue**: a comment whose first line is `/claim <agent-id>`, then a 3 to 5 bullet plan.
3. **A branch** `<type>/<short-name>` (lot, fix, feat, chore, docs) from the up-to-date `master`; atomic commits.
4. **Test first**: the test is written and seen red for the right reason before the code.
5. **Local checks before pushing**: `bash scripts/local-check.sh` (`--quick` for the changed paths). It replays the
   jobs of `.github/workflows/ci.yml` and prints OK, FAILED or INCOMPLETE (a missing tool is never green):

   | Job | Checks |
   |---|---|
   | `Repository checks` | markdownlint, actionlint, JSON validity, README standard, diagrams up to date, relative links, genericity guard and its tests |
   | `Node (install, tsc, lint, test, build)` | Node version, `yarn install --immutable`, `yarn tsc`, `yarn lint` (import boundaries of ADR 0001), `yarn test --coverage` against a PostgreSQL 16 service, `yarn build`, `yarn check:generated` |

6. **A draft PR**, `Closes #n`, what was verified and what was not. "Ready for review" when everything is done and
   reviewed: the CI does not run on a draft.
7. **Review**: a reviewer different from the author (a human, or another model for an agent). Answer every finding.

No DCO sign-off is required. By contributing you agree that your contribution is licensed under the
[Apache License 2.0](LICENSE).

## Database tests (PostgreSQL 16)

The store is tested against a real PostgreSQL 16 (SUITE.md §3; SQLite is never a target). Point the tests at a
database with `SPEND_TEST_PG_URL`; without it the database suites are skipped and say so. A throwaway local cluster:

```bash
PG=/usr/lib/postgresql/16/bin; DIR=$(mktemp -d)
$PG/initdb -D "$DIR/data" -U postgres >/dev/null
$PG/pg_ctl -D "$DIR/data" -o "-p 54329 -k $DIR" -l "$DIR/log" start
export SPEND_TEST_PG_URL="postgresql://postgres@localhost:54329/postgres"
yarn test
```

## Labels and triage

Every issue carries a type, a priority, a difficulty and a status (`status: needs-triage` until triage; then
`status: ready`, `status: claimed`, `status: blocked`, `status: needs-decision`). Project labels say where the work
is: `area: frontend`, `area: backend`, `area: engines`, `area: templates`, `area: docs`, `area: ci`. Reports from
forks carry `fork-change`.

## Lots and architecture decisions

Work is planned in lots ([docs/LOTS.md](docs/LOTS.md)): one `type: epic` issue per lot, sub-issues for the tasks. A
decision that is hard to reverse is an ADR ([docs/adr/README.md](docs/adr/README.md)) in the same PR; a deviation
from the spec also gets a `proposed` entry in [docs/DECISIONS.md](docs/DECISIONS.md) and a `status: needs-decision`
issue.

## Database migrations

A file of `plugins/gcp-spend-protection-backend/migrations` is named `YYYYMMDD000000_what_it_does.js`, and the number
only orders them: it is not today's date. A new one takes **the day after the newest number on `master`**. Never edit or
renumber a released one. When a merge of `master` brings a number equal to or later than yours, rename yours after it
before your pull request merges, and give it its row in the "To go back" table of the changelog.

## What a PR must keep true

- The tests pass, and each new test fails without the change. Engines keep coverage ≥ 80 %.
- `templates/`, `HOW_TO_INTEGRATE.md` and `docs/iam-permissions.md` are a public contract: changes are backward
  compatible (new keys optional or with a default) and documented in the same PR.
- Every external write goes through `shadowWrite()`; shadow mode stays the default; billing is never unlinked.
- The README stays up to date: badges, architecture diagram, progress table (`/readme-update`, or by hand).
- No secret, no personal data, no company name, project id, billing account or internal URL anywhere.
- Never invent a Backstage or Google Cloud API, field or permission: cite the official documentation.

## Genericity: nothing company-specific

The repository is used as is by every adopter (`docs/DECISIONS.md` › `repo.genericity`): no real project id or
number, billing account, organisation, environment name, host, URL, service account, e-mail, team or company name, in
code, tests, fixtures, templates or docs. Examples use placeholders: `<gcp-project-id>`, `<billing-account-id>`,
`<service-account-email>`, `<host>`; `example.com`, `*.test`; synthetic names such as `env-a`, `demo-project-001`.
Environment names are configuration keys: code never compares one to a literal.

`scripts/genericity-check.py` enforces it in CI and in `scripts/local-check.sh` (its tests:
`python3 -m unittest discover -s scripts/tests`). Each finding prints `file:line`, the rule, the matched text and the
placeholder to use. Only a legitimate exception (an official documentation host cited as a source, a fixed public
identifier) goes in `scripts/genericity-allowlist.txt`, `rule-id  path-glob  exact-text  # reason`; an entry without
a reason or that no longer matches fails the check.

## Working in a fork

Changed the plugin, a template or the playbook in your fork? Open a **Fork change** issue here (intent, change,
failure it answers), even without a PR. Coding agents in a fork do it for you, with your OK: see
[AGENTS.md](AGENTS.md) › Working in a fork. **Upstream first**: an integration problem is reported here before any
local patch.

## Reading the project state

The labels say where each issue stands; the progress block of the [README](README.md) gives the view per lot.

## Reporting a flaw

Never in a public issue: use the repository's Security tab, "Report a vulnerability" ([SECURITY.md](SECURITY.md)).
