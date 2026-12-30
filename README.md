<p align="center">
  <img src="docs/assets/banner.png" width="100%" alt="Spend Protection, open-source plug-in for Backstage: catch a runaway project in hours, not at month end. Pacing alerts, growth detector, reversible caps; a project card shows 78 % of budget at 41 % of the month with a pacing warning">
</p>

<h1 align="center">backstage-gcp-spend-protection</h1>

<p align="center">
  <strong>A Backstage plugin that lets project owners govern their own Google Cloud spend, and catches runaway costs in hours, not at month end.</strong><br>
  <sub>pacing alerts · growth detector · self-service budgets · reversible spend caps</sub>
</p>

<p align="center"><sub>license <a href="LICENSE">Apache-2.0</a></sub></p>

<p align="center">
  <a href="https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection/actions/workflows/ci.yml/badge.svg"></a>
  <a href="backstage.json"><img alt="Backstage" src="https://img.shields.io/badge/Backstage-1.57.4-9BF0E1?logo=backstage&amp;logoColor=black"></a>
  <a href="tsconfig.json"><img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&amp;logoColor=white"></a>
  <a href="docs/iam-permissions.md"><img alt="Google Cloud" src="https://img.shields.io/badge/Google_Cloud-Billing_%C2%B7_BigQuery_%C2%B7_Pub%2FSub-4285F4?logo=googlecloud&amp;logoColor=white"></a>
  <a href=".github/workflows/ci.yml"><img alt="PostgreSQL" src="https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&amp;logoColor=white"></a>
  <a href="docs/LOTS.md"><img alt="Status" src="https://img.shields.io/badge/status-pre--alpha-orange"></a>
  <a href="AGENTS.md"><img alt="AGENTS.md" src="https://img.shields.io/badge/AGENTS.md-any_agent-111111"></a>
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-Apache--2.0-blue"></a>
  <a href="CONTRIBUTING.md"><img alt="Contributions welcome" src="https://img.shields.io/badge/contributions-welcome-brightgreen"></a>
  <a href="https://buymeacoffee.com/francoisgn"><img alt="Buy Me a Coffee" src="https://img.shields.io/badge/Buy%20Me%20a%20Coffee-francoisgn-FFDD00?logo=buymeacoffee&amp;logoColor=black"></a>
</p>

> [!IMPORTANT]
> Pre-alpha. See [Progress](#progress).

**TL;DR**: Cloud Billing budgets alert once a monthly threshold is crossed; a leaked key or a runaway AI workload can
burn thousands before that. This plugin compares month-to-date spend with the elapsed month (**pacing**), scores the
last 6 and 24 hours against a 28-day robust baseline (**growth**: median/MAD, doubling time), counts a repeated signal
on its open alert instead of raising another, and lets a project owner set the budget within per-environment
guardrails. A **reversible hard cap** with a safety margin calls your webhook or your own provider module and can be
lifted, arms Google spend caps per service, or stops some VMs and Cloud Run services and restores them
([what a cap does not do](#what-a-cap-does-not-do)). Shadow mode by default. Status:
**pre-alpha** (see [Progress](#progress)).

## Install

**Needs** Backstage 1.58 (1.57 with one more line), PostgreSQL, Yarn 4 and Node `^24.15.0 || ^26.13.0`. The packages
come from GitHub (nothing is on npm yet), pinned to one commit, the one recommended today:

```text
b3eae5455bd13213a90cad2085434d0a435bc503
```

It is the `<sha>` of [Install from GitHub](HOW_TO_INTEGRATE.md#install-from-github); the whole playbook is
[HOW_TO_INTEGRATE.md](HOW_TO_INTEGRATE.md). Spend Protection pins gcp-core `a09edd3`, and an application holds one
gcp-core: with other plugins of the suite, read step 1 of that section.

**Not tried on a real billing account.** Start in simulation (`mode: shadow`, the default, and gcp-core's simulated
clients): nothing is written and nothing is stopped. Then use a test project before any project that matters. What to
grant, only for what you switch on: [docs/iam-permissions.md](docs/iam-permissions.md), with a Terraform example in
[`templates/terraform`](templates/terraform/).

### What a cap does not do

A hard cap is not a hard limit on the bill:

- **It may not apply when you save it**: with `gitops.writeHardCap`, it waits for the merge of the budget file
  (the table "When a saved cap takes effect" in the [playbook](HOW_TO_INTEGRATE.md)).

- **Nothing is enforced by default**: the plugin starts in shadow mode, and its default provider, Google spend caps,
  does nothing until you name the services and who may be capped.
- **The workload stop leaves a lot running.** It stops Compute Engine VMs and Cloud Run services only, and leaves up
  most VMs with a public address (a temporary one would be lost), managed instance groups (GKE nodes included), Spot
  VMs, VMs with a local SSD, and [more](HOW_TO_INTEGRATE.md#stopping-workloads-reversible-workload-stop). Disks are
  still billed.
- **A workload stop that could not restore everything blocks the next cap** of the project, Google spend caps included,
  until somebody starts what is left or FinOps releases it.
- **A Google spend cap counts per service**, each listed one up to the whole amount: the project total is not capped and
  can go well past it ([Google spend caps](HOW_TO_INTEGRATE.md#google-spend-caps-gcp-native-spend-cap)).

## What's new

- **2026-12-28**: a request FinOps settled by saving the policy is closed with **Already settled**, without approving or
  refusing it; **Refresh** reads the requests again ([#161](https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection/pull/161)).
- **2026-12-28**: **Ask to lift again** tries at once what was waiting for a later try
  ([#157](https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection/pull/157)).
- **2026-12-28**: FinOps approves or rejects exception requests on the page, with another amount or a last day if need
  be ([#155](https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection/pull/155)).
- **2026-12-27**: **Lift the cap** on the page, and **Release** for FinOps when a lift does not end
  ([#151](https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection/pull/151)).
- **2026-12-27**: after a workload stop that could not restore everything, no new cap until it is settled; read before
  you upgrade ([#150](https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection/pull/150)).
- **2026-12-27**: the budget file can carry the hard cap, off until you set `gitops.writeHardCap`; with it on, **a hard
  cap waits for the merge** of its change request (a lift does not)
  ([#141](https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection/pull/141)).
- **2026-12-26**: a month starts and a day is cut at midnight US Pacific time, as Google bills; read before you upgrade
  ([#134](https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection/pull/134)).
- **2026-12-26**: a hard cap can stop some VMs and Cloud Run services and restore them, on the projects you allow;
  [most VMs with a public address stay up](#what-a-cap-does-not-do)
  ([#129](https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection/pull/129)).

All changes and what to do when you upgrade: [CHANGELOG.md](CHANGELOG.md).

## What it changes, concretely

| Today | With the plugin |
|---|---|
| A budget email after the money is spent | A pacing alert when spend runs ahead of the month, a growth alert within hours of an explosion |
| A ticket to FinOps to change a project budget | Self-service within per-environment ceilings; above them, an exception request with justification, that FinOps approves or rejects on the page |
| Pub/Sub budget messages several times a day, each one an email | One open alert per project and signal (per crossed threshold for a budget); a repeat is counted on it, and a new one opens only after it resolved (new month, or a quiet period). Shown on the page, not mailed |
| "Hard caps" that unlink billing and can destroy resources | Reversible caps only, opt-in per environment, with margin, audit and a lift action, through Google spend caps (per service), a workload stop, a webhook or a provider module |

![The /gcp-spend page in shadow mode, synthetic data: a card for a hard cap in force with the reason to give and a Lift the cap button, one exception request to decide with Approve, Reject and Already settled, then six projects with month-to-date spend, threshold or environment default, share used, pacing, cap, 30-day line and budget state](docs/assets/gcp-spend-page.png)

The same facts as text (synthetic data, shadow mode, seen by FinOps):

- at the top, a card for the project a hard cap holds: the reason to give, and **Lift the cap**;
- the requests to decide: who asks what, what applies now, the spend so far, where the project would stop, why, and
  **Approve**, **Reject** or **Already settled**;
- a row for each project, with its month-to-date spend, threshold (or the environment default), share used, pacing, cap, the last
  30 days and the budget state; the capped project says so and leads to its card;
- below the table, the user's own requests.

## How it works

What a project owner sees, and what a budget change goes through:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/functional-dark.svg">
  <img src="docs/diagrams/functional.svg" width="100%" alt="How it works for a project owner: the spend-scan job reads the billing export and the push endpoint receives budget notifications; both store alerts, shown on the /gcp-spend page. A threshold change passes the environment's guardrails, then is refused, saved and mirrored to a Cloud Billing budget, or becomes an exception request sent to FinOps, who approves or rejects it on the page">
</picture>

- **Watch.** The `spend-scan` job reads the billing export in BigQuery on a schedule, and compares the spend with the
  month (pacing) and the last hours with the usual level (growth). Cloud Billing budget notifications arrive over
  Pub/Sub: the push endpoint checks the Google-signed token, and raises an alert only for a budget it knows. Both sources
  are switched on in the configuration.
- **See.** Costs and alerts are kept in PostgreSQL; a repeated signal adds to its open alert instead of opening another.
  The `/gcp-spend` page shows the projects the user can access, with their spend, pacing, alert level and budget sync,
  the user's own exception requests and, for FinOps, the requests to decide. Alerts are shown there only: none is mailed.
- **Change.** A new monthly threshold goes through the guardrails of the project's environment (minimum, self-service
  ceiling, allowed cap mode and margin). Outside them, it is refused and the reason shown.
- **Within the ceiling**, it is saved and audited, then the `budget-sync` job writes the Cloud Billing budget through the
  Budgets API, or opens a change request in Git (`mutationMode: gitops`). Shadow mode, the default, skips that write.
- **Above the ceiling**, it becomes an exception request with its justification; the `spend-notify` job sends it to
  FinOps by mail, with a ticket as an option. It waits while gcp-core is in shadow mode. FinOps approves it on the
  page, with another amount or a last day if need be, or rejects it with a reason, or closes it as already settled. One may
  decide their own request: the audit log records it and the other approvers are mailed. The requester is mailed the
  decision, and an approval with a last day ends by itself.
- **Hard cap:** the `enforce-caps` job reads the spend again from the billing export and, past threshold × (1 + margin),
  calls the enforcement provider (`webhook`, `dry-run`, or yours). The page says `(not enforced)` when nothing would,
  and gives a project a cap holds a card with **Lift the cap**.
- **Google spend caps:** with `gcp-native-spend-cap`, allow-listed projects get one Google cap per listed service
  ahead of time; Google pauses the service, the page says which, and a lift resumes it.
- **Workload stop:** with `reversible-workload-stop`, a crossing stops running VMs and Cloud Run services of an
  allow-listed project, [not all of them](#what-a-cap-does-not-do); a lift restores exactly those.
- **Not built:** no quota override, it could not be undone.

What the repository contains, and what it talks to:

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/diagrams/architecture-dark.svg">
  <img src="docs/diagrams/architecture.svg" width="100%" alt="What it is made of: a frontend package calls a backend package over REST, both import the -common package, next to templates, schemas and the CI workflows. The backend receives signed Pub/Sub pushes, stores in the PostgreSQL of Backstage and calls gcp-core, which reaches the Budgets API, BigQuery, the Git host, mail and ITSM">
</picture>

| Part | Role |
|---|---|
| `gcp-spend-protection` | Frontend: the `/gcp-spend` page, its configuration drawer, the lift card and the requests to decide, for the new frontend system, with a legacy export. Calls the backend over REST, as the signed-in user |
| `gcp-spend-protection-backend` | REST routes, the Pub/Sub push endpoint, the six jobs (`spend-scan`, `alert-resolve`, `budget-sync`, `spend-notify`, `enforce-caps`, `follow-lifts`), the store and its migrations |
| `gcp-spend-protection-common` | Configuration, permissions and the pure engines (pacing, growth, alerts, budget, guardrails), imported by both |
| `gcp-spend-protection-node` | The enforcement provider contract and its extension point |
| `templates/`, `schemas/` | For adopters: wiring, Terraform, the budget file's schema and the CI jobs that validate it |
| `.github/workflows/` | CI: documentation checks, lint, tests on PostgreSQL, build |
| PostgreSQL (outside) | The plugin's Backstage database: costs, alerts, policies, requests, audit |
| Pub/Sub (outside) | Carries the notifications of the Cloud Billing budgets to the push endpoint |
| [gcp-core](https://github.com/gcp-backstage-plugins/backstage-gcp-core) (outside) | Project access and the way out to the Budgets API, BigQuery (read only), the Git host (budget files), mail and ITSM (exception requests). By default it only simulates or logs |

Budgets and change requests are written only when shadow mode is off in both this plugin and gcp-core. Decisions:
[docs/adr/](docs/adr/README.md). Diagram sources: [docs/diagrams/](docs/diagrams/README.md).

## Progress

<!-- harness:begin progress -->
| Lot | Scope | State | Issue / PR |
|---|---|---|---|
| LOT-001 | M1 Backend core: engines, schema, billing signals | 🟢 ready | #1 |
| LOT-002 | M2 Self-service UI: spend list, configurator, exception requests, budget sync | 🟢 ready | #12 |
| LOT-003 | M3 Admin operations: alert triage, approvals, policies, reversible hard caps | 🟢 ready | #19 |
| LOT-004 | M4 BI, CSV exports, OpenAPI, end-to-end tests and release docs | 🟢 ready | #27 |
<!-- harness:end progress -->

Open decisions: [#38](https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection/issues/38) (GitOps mode: a newer
amount waits for the open change request, ADR 0006). Decided: a second requester gets 409 while another exception
request is pending (ADR 0007, #40).

## Quick start

To install the plugin in your Backstage, see [Install](#install).

To work on the plugin itself: Node `^24.15.0 || ^26.13.0`, a PostgreSQL 16 for the database tests. Yarn is committed in
`.yarn/releases`.

```bash
git clone git@github.com:gcp-backstage-plugins/backstage-gcp-spend-protection.git && cd backstage-gcp-spend-protection
# or over HTTPS: git clone https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection.git
yarn install --immutable
yarn tsc && yarn lint && yarn test && yarn build
bash scripts/local-check.sh   # everything CI runs, with a summary
```

## Configuration

Every key is annotated in [templates/app-config.example.yaml](templates/app-config.example.yaml) (root
`gcpSpendProtection`): `mode` (`shadow` by default), `mutationMode` (`api` or `gitops`), the billing export table, the
Pub/Sub push audience and service account, per-environment policies, pacing and growth thresholds, the enforcement
provider. IAM: [docs/iam-permissions.md](docs/iam-permissions.md).

## Source map

What is in the repository today (the plan is [docs/LOTS.md](docs/LOTS.md)).

<!-- readme:begin sitemap -->
```text
README.md           — this page
CHANGELOG.md        — what changed, for adopters, and what to do when you upgrade
AGENTS.md           — rules for coding agents, including those integrating the plugin
HOW_TO_INTEGRATE.md — the adopter playbook, for humans and agents: inspect, configure, wire, verify, report upstream
CLAUDE.md           — entry point for Claude Code: imports AGENTS.md and the Belayline essentials
CONTRIBUTING.md     — how to contribute: issue, branch, checks, draft PR, review
CODE_OF_CONDUCT.md  — participation rules
SECURITY.md         — how to report a vulnerability privately
docs/               — spec, ADRs, operator decisions, lot plan, IAM permissions, diagrams
plugins/            — the four packages: gcp-spend-protection (frontend), -backend, -common (contracts, pure engines), -node (enforcement extension point)
schemas/            — JSON Schema of the budget file
templates/          — adopter kit: app-config example, wiring, Terraform IAM, CI jobs
LICENSE             — Apache-2.0
NOTICE              — attribution notice
backstage.json      — the Backstage release the workspace is pinned to
package.json        — yarn workspace root and its scripts
tsconfig.json       — shared TypeScript configuration
yarn.lock           — pinned dependency tree
scripts/            — local-check.sh (the CI replay), genericity guard, generated-file and import-boundary checks
.github/            — CI and harness workflows, issue and PR templates, labels, repository settings
.harness/           — vendored Belayline harness (do not edit)
.claude/            — agents and skills of the harness for Claude Code
```
<!-- readme:end sitemap -->

## Part of the suite

One family of Backstage plugins on a shared foundation, `gcp-core`
([suite contract](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/HEAD/docs/suite/SUITE.md)):

| Plugin | Repository | Role |
|---|---|---|
| gcp-core | [backstage-gcp-core](https://github.com/gcp-backstage-plugins/backstage-gcp-core) | Shared foundation: auth, project scoping, ITSM, GitOps, helpers, UI kit |
| gca-license-manager | [backstage-gca-license-manager](https://github.com/gcp-backstage-plugins/backstage-gca-license-manager) | Gemini Code Assist named-user licenses |
| looker-core-admin | [backstage-looker-core-admin](https://github.com/gcp-backstage-plugins/backstage-looker-core-admin) | Looker (Google Cloud core) access, seats, FinOps |
| **gcp-spend-protection** | this repository | Budgets, pacing and growth alerts, reversible caps |
| gcp-api-allowlist | [backstage-gcp-api-allowlist](https://github.com/gcp-backstage-plugins/backstage-gcp-api-allowlist) | GitOps self-service of GCP APIs |
| apigee-explorer | [backstage-apigeeX-explorer](https://github.com/gcp-backstage-plugins/backstage-apigeeX-explorer) | Apigee X explorer |

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md): **an issue first**, a branch, test first, `bash scripts/local-check.sh`, a
draft PR and a review by a model or person other than the author. **Upstream first**: if you integrate the plugin and
hit a problem, a missing hook or a hard-coded value, open an issue here before patching locally
([AGENTS.md](AGENTS.md)). Coding agents: [AGENTS.md](AGENTS.md). Security flaws: [SECURITY.md](SECURITY.md), never a
public issue. Participation: [Code of Conduct](CODE_OF_CONDUCT.md).

## License

[Apache License 2.0](LICENSE); see [NOTICE](NOTICE). The vendored harness in `.harness/` keeps its own MIT licence.
