# Operator decisions

The operator's **standing** decisions, read by every agent before it acts. Only rows `in force` bind. A decision
given in a comment or in chat is not one until it is recorded here: the agent that receives it adds the row in its
next commit, quotes the source (link, date), and until then says "recorded: not yet". A new decision that contradicts
one in force names it: the old row becomes `replaced by <date>` (a freeze that ends: `lifted <date>`), so a scope key
has at most one row `in force` (`.harness/scripts/decisions-check.py`, run by the docs job; delete this file to
switch the rule off).

Newest first. Scope key: short and stable (`children.max`, `merge.policy`). One sentence per decision. Status:
`in force`, `replaced by <date>` or `lifted <date>`. Not here: architecture decisions (`docs/adr/`) and one-off
answers that are not standing rules.

The suite decisions D1–D12 are defined in
[SUITE.md](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/HEAD/docs/suite/SUITE.md); only those that
bind this repository are recorded here.

| Date | Scope key | Decision | Source | Status |
|---|---|---|---|---|
| 2026-12-30 | `deps.age-gate` | The age gate goes down to 3 days for the less severe and 24 hours for the most severe advisories; and as long as no live version has been delivered to the first adopter, no delay is applied. How it is applied (the agents' way, not the owner's words): until the first live version, no waiting; a version that is needed is let through at once by its exact number in `npmPreapprovedPackages`, and the gate stays in `.yarnrc.yml` because the security check requires it. | Operator, 2026-12-30 (orchestrator relay) | in force |
| 2026-12-28 | `approvals.self-approval` | May somebody approve their own request? Owner's answer: "Yes, everywhere": allowed, and recorded in the audit log, as in GCA. It replaces the refusal built in #155. | Owner, decision sheet of 2026-12-28, read 2026-12-30 (comment on #21) | in force |
| 2026-12-28 | `requests.exception-end` | What comes back when an exception ends (#21)? Accepted as built: what applied before the first exception; without an earlier policy, the environment's ceiling as a soft cap; FinOps and the requester are told 3 days before. | Owner, decision sheet of 2026-12-28, read 2026-12-30 (comment on #21) | in force |
| 2026-12-28 | `enforcement.cap-rules` | All accepted as built (#24, #96): a cap cancelled in Backstage does not come back when its old request is merged; a cap refused in Git does not apply when that mode is left; a lift asked again covers a cap raised since; "Release" does not. | Owner, decision sheet of 2026-12-28, read 2026-12-30 (comment on #24) | in force |
| 2026-12-26 | `budget-file.cap-enforcement` | Does the budget file say which mode enforces the cap (#96)? Owner's answer: "Yes: a third field (Google, webhook or nobody)." | Owner, 2026-12-26 (decision sheet) | in force |
| 2026-12-26 | `budget-file.cap-merge` | Is the plugin the only one to write this file, with a cap that applies as soon as it is saved in Backstage (#96)? Owner's answer: "No: the cap waits for the merge in Git. #141 changes accordingly before its merge." Replaces the proposed `budget-file.writer`. | Owner, 2026-12-26 (decision sheet) | in force |
| 2026-12-26 | `enforcement.native-arm-ahead` | Arm Google's cap ahead of the crossing (#25)? Owner's answer: "Yes, with the warning shown before the save." | Owner, 2026-12-26 (decision sheet) | in force |
| 2026-12-26 | `enforcement.native-gitops` | Write this cap directly at Google even when budgets go through Git (#25)? Owner's answer: "Yes, said clearly in the guide. A cap can be lifted without waiting for a merge." | Owner, 2026-12-26 (decision sheet) | in force |
| 2026-12-26 | `enforcement.native-disarm` | Remove Google's cap as soon as the policy no longer wants it, back to simulation and hand-made changes included (#25)? Owner's answer: "Yes." | Owner, 2026-12-26 (decision sheet) | in force |
| 2026-12-26 | `enforcement.workload-stop-kept` | What does the reversible stop leave running (#24)? Owner's answer: "Machines with a temporary public address, Dataproc nodes and machines on a schedule stay up; their number is shown before the cap is turned on." | Owner, 2026-12-26 (decision sheet) | in force |
| 2026-12-26 | `enforcement.workload-start-limit` | What about a machine that Google does not start again (#24)? Owner's answer: "Try for 7 days, then tell. No new cap on this project until it is settled." | Owner, 2026-12-26 (decision sheet) | in force |
| 2026-12-26 | `engines.billing-day` | Cut the days at Pacific time too (#130)? Owner's answer: "Yes." | Owner, 2026-12-26 (decision sheet) | in force |
| 2026-12-26 | `engines.billing-month` | Costs, pacing and alerts follow Google's billing month (midnight US Pacific time) instead of the UTC month. It replaces only that part of `engines.open-points`; the rest of that row stays in force. | Owner, 2026-12-26 (session) | in force |
| 2026-12-25 | `alerts.recipients-and-channels-access` | Everything open: whoever may set a project may turn off the default e-mails and use an existing channel. Replaces the proposal of 2026-12-24 (#100). | Owner, 2026-12-25 (decision sheet, question 8) | in force |
| 2026-12-25 | `budgets.second-budget` | A budget made by hand exists: the plugin makes a second one and warns. | Owner, 2026-12-25 (decision sheet, question 9) | in force |
| 2026-12-25 | `budgets.hand-changed-amount` | Keep Google's amount and signal the difference. Replaces "the saved amount wins". | Owner, 2026-12-25 (decision sheet, question 10) | in force |
| 2026-12-25 | `alerts.contacts-consent` | Alert contacts typed without the person's prior consent are accepted as built. | Owner, 2026-12-25 (decision sheet, question 1) | in force |
| 2026-12-25 | `budget-file.hard-cap` | The budget file carries the cap only once the Google enforcement modes exist (#24, #25): #96 waits for them. External systems that act on a cap use the `webhook` enforcement provider (decided 2026-12-23, unchanged). | Owner, 2026-12-25 (decision sheet, question 17) | in force |
| 2026-12-23 | `ui.backstage-ui` | The whole plugin suite draws its screens with `@backstage/ui`, the official Backstage component library, and its design tokens: no hand-made control where the library has one (#101). Reason: the screens look and behave like the rest of a Backstage portal; replaces nothing. | Operator, 2026-12-23 (orchestrator relay; same key in gcp-core's `docs/DECISIONS.md`) | in force |
| 2026-12-23 | `deps.ldapts` | The 7-day age gate is waived for `ldapts@9.3.11` only, the transitive dependency of `gcp-core-node` at the pinned commit; the exception in `.yarnrc.yml` is removed after 2026-12-29, and the gate stays on for everything else. Reason: the pin that carries the `@backstage/ui` kit needs it; replaces nothing. The exception has ended: the version cleared the gate on 2026-12-29 at 21:46 UTC and the entry was removed on 2026-12-30 (#102). | Operator, 2026-12-23 (orchestrator relay; same key in gcp-core's `docs/DECISIONS.md`) | in force |
| 2026-12-23 | `alerts.recipients-and-channels` | Next to the typed e-mail addresses, the plugin also offers to reference an existing notification channel and to disable the default IAM recipients of a budget's alerts. Reason: the operator chose to offer both now rather than wait for an adopter; extends `alerts.contacts`, replaces no row; who may use either is not decided; #100. | Operator, 2026-12-23 (orchestrator relay) | in force |
| 2026-12-23 | `alerts.contacts-gitops` | In `mutationMode: gitops` the typed e-mail addresses are written in the budget file of the change request, the adopter's Terraform creates the notification channels, and the plugin gets no write permission for them. Reason: in this mode the plugin proposes a change and the adopter's Terraform applies it; accepted knowing that the addresses are visible in the Git repository; narrows `alerts.contacts`, under which the plugin creates the channels, to the other mode; #99. | Operator, 2026-12-23 (orchestrator relay) | in force |
| 2026-12-23 | `budget-file.hard-cap` | Of the hard cap, the GitOps budget file carries only the mode and margin the plugin already stores, and only once LOT-003 enforces them; external systems that act on a cap use the `webhook` enforcement provider. Reason: the plugin stays the one that enforces, under ADR 0003 (never on a notification alone), which this follows and does not change; replaces nothing; #96. | Operator, 2026-12-23 (orchestrator relay) | replaced by 2026-12-25 |
| 2026-12-23 | `alerts.contacts` | Alert contacts are typed by the user as e-mail addresses; the plugin creates and manages the Cloud Monitoring notification channels they need, every such write through the shadow boundary. In `mutationMode: gitops` the channels are created by the adopter's Terraform, not by the plugin (`alerts.contacts-gitops`). Reason: users do not create Monitoring channels themselves, and a Cloud Billing budget has no e-mail field; adds a write path to those of ADR 0002, replaces no row; #95. | Operator, 2026-12-23 (orchestrator relay) | in force |
| 2026-12-09 | `deps.google-auth` | The suite uses one `google-auth-library` major, 11.x (range `^11.3.4`), in every package that declares it; gcp-core moves first (gcp-backstage-plugins/backstage-gcp-core#65), the plugins follow in the same range (gcp-backstage-plugins/backstage-gcp-core#52). Here `plugins/gcp-spend-protection-backend` declares it (OIDC verification of Pub/Sub push requests) and the gcp-core pin moves to 37865aa so the tree holds one direct copy of 11. The only tolerated copy of 9.x is the one held by the chain `@backstage/backend-defaults` → `@google-cloud/storage` 7, until Backstage moves; it is declared by no suite package, and any other copy of 9.x (another chain, another Backstage package, a direct declaration) is a finding; gcp-backstage-plugins/backstage-gcp-core#52 stays open until Backstage moves. | Operator, issue body of gcp-backstage-plugins/backstage-gcp-core#52 (2026-12-09); tolerance of the transitive copy confirmed by the operator on 2026-12-11 | in force |
| 2026-12-09 | `gitops.replaced-budget` | In `mutationMode: gitops`, the recovery from a replaced budget id is the documented SQL reset of the project's record (`HOW_TO_INTEGRATE.md`); the plugin re-ties nothing automatically beyond tying a replaced id back once the Budgets API no longer lists the budget that replaced it. | Operator decision on #41 / PR #64 | in force |
| 2026-12-09 | `itsm.requester-update` | When its requester updates a pending request, the next version gets a new ITSM event (action `threshold_request.update`), hence a new ticket per version, linked to the earlier one by `details.previousTicketKey`; updating the existing ticket is not planned. | Operator, 2026-12-09 (#42) | in force |
| 2026-12-09 | `deps.bot-prs` | Exception to G2 for bot dependency PRs: a Dependabot minor or patch PR with green CI, inside the npm age gate, is merged directly without an adversarial review; a major upgrade of a Backstage-managed package (`react`, `react-dom`, `@types/react*`, `express`, `eslint`) is closed and goes through `yarn backstage-cli versions:bump`; `google-auth-library` 9 → 11 was held until gcp-backstage-plugins/backstage-gcp-core#52 moved the suite; settled on 2026-12-11 by the bump of the plugins in the same range (`deps.google-auth`), which replaces Dependabot's own PR. | Operator, 2026-12-09 | in force |
| 2026-12-09 | `deps.audit` | Suite rule G5, amended (gcp-backstage-plugins/backstage-gcp-core#47; the same row in every suite repository): advisories of development dependencies and low and moderate advisories count, so `scripts/yarn-audit.sh`, the same script in every repository, audits every environment from severity low (`--environment all --severity low --no-deprecations`; a deprecation notice is not an advisory). An advisory is fixed with a root resolution, identical in every repository, when a fixed version exists inside the range its dependents declare and has cleared the 7-day age gate; each resolution is checked against its advisory and removed at the next Backstage bump: `ws` ^8.23.0; `websocket-driver` ^0.8.3 (exempted from the age gate by the operator from 2026-12-07 until it cleared it on 2026-12-08; no pre-approval left in `.yarnrc.yml`); `tar` ^7.5.24 (1251118); `minimatch@npm:^11.0.1` and `minimatch@npm:^11.0.5` to ^11.0.10 (1251593); `prismjs` ^1.30.0 (1105770: `refractor` 3.6.0 declares ~1.27.0 but loads only `prismjs/components/prism-core`, whose only change from 1.27.0 to 1.30.0 is the one-line fix of the advisory; type check, tests and build pass). Otherwise the advisory is a dated exception, ignored by its ID in `scripts/yarn-audit.sh`, dismissed in Dependabot with this reason, re-checked and removed at the next Backstage bump: the tar advisories fixed only in tar 8 (risk accepted on 2026-12-06, 1251785 and 1251786 added on 2026-12-08: tar 8 breaks Backstage's URL reader, which requires tar ^7; the Dependabot tar alerts are dismissed as tolerable risk and reopened at the Backstage bump to tar 8, gcp-backstage-plugins/backstage-gcp-core#37); and, from 2026-12-09, the advisories with no fixed version inside the declared range: `elliptic` <= 6.6.1 (1112030, no fixed version; bundler polyfills `browserify-sign` and `create-ecdh`), `glob` 7, 8, 10 and 13 (1250742, 1250818, fixed only in 14.0.6; build and test tooling), `minimatch` 9 and 10 (1244623, 1251034, fixed only in 11; build and test tooling), `uuid` 3, 8, 9 and 10 (1119441, fixed only in 11.1.1; every caller uses `v4()` without a buffer, the flaw is in v3, v5 and v6 with `buf`), `@octokit/request` 6, `@octokit/request-error` 3 and `@octokit/plugin-paginate-rest` 6 (1112248, 1102256, 1102898, fixed only in later majors; `@octokit/rest` ^19 declared by `@backstage/integration` and `@backstage/backend-defaults`), `i18next` 22 (1250194, fixed only in 26.3.4; `@backstage/core-app-api` declares ^22.4.15 and loads translation resources from code), and, from 2026-12-10, `css-what` 6 (1252497, 1252498, 1252499, fixed only in 8.1.0, an ES module outside the ^6 that `css-select` 4 declares, through `renderkid` and `svgo`; build tooling of the Backstage CLI). Amended on 2026-12-25: `domutils` 2 (1254456, 1254458, 1254459, 1254460, 1254538; fixed only in 4.1.0, an ES module outside the ^2 that `css-select` 4 and `htmlparser2` 6 declare, through `renderkid` and `svgo`) is accepted until 2027-01-31 or the next Backstage bump, whichever comes first (only build tools pull it, adopters do not install it); `tar` <= 7.5.24 (1253684, GHSA-9239-v992-p74f) is the renumbered 1251643 already accepted, listed under its new ID only, on the terms of the tar advisories above. `glob` 1251594 is no longer reported by the registry (2026-12-25) and is no longer ignored. `mysql2` (1253786) needed no resolution: a lockfile refresh inside ^3.0.0 reaches the fixed version. Applied on 2026-12-30, with no new exception: `node-forge` ^1.6.0 and `minimatch` ^11.0.25 by root resolution, identical in every repository. | Operator, 2026-12-06 (gcp-backstage-plugins/backstage-gcp-core#26), 2026-12-08, 2026-12-09 and 2026-12-10 (gcp-backstage-plugins/backstage-gcp-core#47); Operator, decision sheet of 2026-12-25, question 6 | in force |
| 2026-12-07 | `deps.audit` | Suite rule G5 (backstage-gcp-core `docs/DECISIONS.md` › `deps.audit`, restated here; replaces `deps.audit-resolutions`, whose `tar` >= 8.0.2 broke the rule): transitive advisories are handled once for the suite with identical root `resolutions`, each version checked against its advisory and removed at the next Backstage bump: `ws` ^8.23.0; `websocket-driver` ^0.8.3 (version 0.8.3 was exempted from the 7-day age gate by the operator from 2026-12-07 until it cleared the gate on 2026-12-08; no pre-approval left in `.yarnrc.yml`); `tar` ^7.5.24 with a dated exception in `scripts/yarn-audit.sh` (advisories 1251785 and 1251786 added by operator decision of 2026-12-08) for the tar advisories fixed only in tar 8 (risk accepted by the operator: tar 8 breaks Backstage's URL reader), removed when Backstage moves to tar 8 (gcp-backstage-plugins/backstage-gcp-core#37). | Operator, session of 2026-12-06 (suite rule G5, gcp-backstage-plugins/backstage-gcp-core#26); alignment ordered by the orchestrator session of 2026-12-07 | replaced by 2026-12-09 |
| 2026-12-07 | `security.enforcement-gate` | Security issues #47 (bound the cost of the budget read-back) and #48 (notifications for a known budget id stay trusted) block the hard-cap and enforcement lot (LOT-003), not the LOT-002 merge. | Operator, orchestrator session of 2026-12-07 | in force |
| 2026-12-07 | `merge.g2-conditions` | G2: a PR merges only when (1) the adversarial verdict is APPROVED, (2) CI is green, (3) no review thread (CodeRabbit or human) is unresolved: each is fixed, or answered with a justification or a follow-up issue link, then resolved, and (4) the issues it closes (`Closes #n`) and the security issues are closed; other deferred findings stay open with a label and a link. | Operator, orchestrator session of 2026-12-07 | in force |
| 2026-12-07 | `requests.other-requester` | A pending exception request is updated only by its own requester; another requester's save above the ceiling answers 409 `REQUEST_PENDING` and changes nothing (corrects #17's "the first is updated"); ADR 0007 accepted (#40). | Operator, orchestrator session of 2026-12-07 (#40) | in force |
| 2026-12-06 | `npm.scope` | G4: the suite is not named Belayline (Belayline is only the harness): organization `gcp-backstage-plugins`, npm scope `@gcp-backstage` (`@gcp-backstage/backstage-plugin-gcp-spend-protection`, `-backend`, `-common`, `-node`); this repository switches at the gcp-core pin bump that ships the renamed gcp-core packages, outside `.harness/`. | Operator, session of 2026-12-06 (gcp-core #34, SUITE.md §2) | in force |
| 2026-12-06 | `deps.audit-resolutions` | G5: targeted root `resolutions` to the fixed versions of `tar`, `ws` (>= 8.23.0) and `websocket-driver` (>= 0.8.3), identical in every suite repository, removed at the next Backstage bump (#35, suite issue gcp-core #26). | Operator, session of 2026-12-06 | replaced by 2026-12-07 |
| 2026-12-06 | `engines.open-points` | ADR 0005 accepted: pacing in UTC calendar months, the pacing indicator mapping, the `baselineFloor` and `infoGrowthFactor` keys, a signal after RESOLVED opens a new alert, `allowedCapModes` with `hard_admin_only` (#34). | Operator, session of 2026-12-06 | in force |
| 2026-12-06 | `enforcement.cloud-run-zero` | Cloud Run is capped with manual scaling to 0 instances, not `maxScale=0` (max instances starts at 1); ADR 0003 (#33). | Operator, session of 2026-12-06 | in force |
| 2026-12-06 | `enforcement.native-cap-scope` | Option 1: each configured eligible service gets a native cap budget of the full hard-cap amount (an upper bound per service, not a project total), stated in the impact warning; ADR 0003 (#32). | Operator, session of 2026-12-06 | in force |
| 2026-12-06 | `upstream.issues` | Q8: forks and adopters report upstream first; `Upstream issues: ask` (the agent drafts, the owner approves). | Operator, session of 2026-12-06 (SUITE.md §7) | in force |
| 2026-12-06 | `adopter.kit` | D12: the repository ships `HOW_TO_INTEGRATE.md`, `templates/` (config, wiring, Terraform IAM, GitLab and GitHub CI) and `docs/iam-permissions.md` as a public contract, Jira Data Center and Cloud, GitLab and GitHub. | Operator, session of 2026-12-06 (SUITE.md §6) | in force |
| 2026-12-06 | `npm.publication` | D5: until npm publication, gcp-core packages are consumed as a Yarn git dependency pinned to a commit; a bump is a normal PR. | Operator, session of 2026-12-06 (SUITE.md §2) | in force |
| 2026-12-06 | `npm.scope` | D4: packages are published under the `@belayline` scope (`@belayline/backstage-plugin-gcp-spend-protection`, `-backend`, `-common`, `-node`). | Operator, session of 2026-12-06 (SUITE.md §2) | replaced by 2026-12-06 |
| 2026-12-06 | `core.shape` | D2: the shared foundation gcp-core is a service (`gcpCoreServiceRef`), not a plugin; this plugin uses its project resolver, BigQuery reader, GitOps provider, ITSM hook, notifications and helpers. | Operator, session of 2026-12-06 (SUITE.md §4) | in force |
| 2026-12-06 | `writes.shadow` | Every external write goes through `shadowWrite()`; shadow mode is the default (`gcpSpendProtection.mode: shadow`); billing account unlinking is never implemented. | Operator, session of 2026-12-06 (SUITE.md §5, spec §5.3) | in force |
| 2026-12-06 | `repo.genericity` | No company-specific value in the repository; everything is configuration with a neutral default or a placeholder, overridden by the adopter's YAML in GitOps. | Operator, session of 2026-12-06 (SUITE.md hard rules) | in force |

## Proposed, awaiting the operator

Deviations from the spec that an agent proposes (each with its ADR and a `status: needs-decision` issue). They do not
bind until the operator accepts them; the accepted one moves to the table above as `in force`. Kept outside the
table because `.harness/scripts/decisions-check.py` knows no `proposed` status.

- 2026-12-25 · `enforcement.native-lift-scope` · A lift resumes the paused services only, and holds for them; the caps
  of the project not reached stay armed (the Budgets API lifts an enforced cap only) (#25). Source: Agent proposal. Status: proposed.
- 2026-12-25 · `enforcement.google-allow-list` · The Google providers act only on a project whose environment or id is
  listed, and never on one carrying the exclusion label (`spend-cap-exempt` by default) (#25, #24). Source: Agent
  proposal. Status: proposed.
- 2026-12-25 · `enforcement.workload-stop-excluded` · `reversible-workload-stop` never touches a resource it could not
  restore exactly, a VM with an ephemeral external address included (most VMs with a public address), and overrides no
  quota (deviates from spec §5.3 and ADR 0003) (#24). Source: Agent proposal, 2026-12-25. Status: proposed.
- 2026-12-25 · `enforcement.workload-stop-nothing` · A workload stop that stopped nothing is not a cap: not `enforced`,
  not `capped`, with the reason (#24). Source: Agent proposal from the review of #129, 2026-12-25. Status: proposed.
- 2026-12-25 · `enforcement.workload-stop-stays-off` · A VM the cap may have stopped that stays off is never `lifted`:
  the lift stays not confirmed, names it and says what to do, until somebody starts it or FinOps releases the cap; no
  new cap meanwhile (#24). Source: Agent proposal from the review of #129, 2026-12-25. Status: proposed.
- 2026-12-06 · `gitops.open-change-request` · In `mutationMode: gitops`, a save made while the project's change request is open waits (state `PENDING`, reason shown) and is proposed once that request is merged or closed; the open request is not updated, because gcp-core's GitOps provider cannot update one. Deviates from #16 ("updated, not duplicated"); ADR 0006, #38. Source: Agent proposal, 2026-12-06. Status: proposed.
- 2026-12-24 · `budgets.adoption` · A budget is written only with proof that this installation created it or that
  `budgets.adopt` named it (a budget recorded before, or from a GitOps notification, needs that entry). On an adopted
  budget only the amount, a missing topic and the alert contacts are written; adoption is refused when the budget would
  not measure the project's whole monthly spend in the policy's currency, has a spend cap or another topic; the saved
  amount is written over a hand change only when it is no longer the one last written, or asked for
  (`budgets.hand-changed-amount`). A budget
  over more projects, the whole account or part of the spend is
  named and does not block. A mistake in `budgets` stops every budget write, not the backend. A project number or inventory answer that
  cannot be read is unknown: nothing is created on it. Source: Agent proposal from #117, 2026-12-24. Status: proposed.
- 2026-12-25 · `budgets.unproven-own` · No second budget is made unasked beside one that may be the plugin's own: a
  budget recorded without proof of origin, or an unrecorded budget of the project that carries the plugin's exact name
  or a channel it created (not its Pub/Sub topic, which budgets made by hand may share). It waits for `budgets.adopt` or `budgets.allowSecond`, so a lost
  database, a Terraform apply before a switch to `api`, or an upgrade never duplicates it. After a creation whose answer
  was lost, none is made again for 24 hours while it is not listed. The warned second budget of `budgets.second-budget`
  is only for a budget that carries nothing of the plugin. Source: Agent proposal from the review of #127, 2026-12-25.
  Status: proposed.
- 2026-12-25 · `budgets.amount-at-upgrade` · At the upgrade to `budgets.hand-changed-amount`, a project whose budget
  sync was not `SYNCED` still has its saved amount to be written: that write may replace an amount changed in Google
  meanwhile, because nothing tells the two apart. Source: Agent proposal from the review of #127, 2026-12-25.
  Status: proposed.
- 2026-12-25 · `alerts.defaults-off-trace` · Each turning off or back on of the default e-mails through the plugin is an
  audit row, FinOps sees on the project list that they are off, and the form's warning says what is lost: nobody who
  runs the billing account is then told by e-mail. Added to the answer `alerts.recipients-and-channels-access`.
  Source: Agent proposal, 2026-12-25. Status: proposed.
- 2026-12-25 · `budgets.hand-changed-amount-restore` · The difference is shown with both amounts, and one explicit action
  puts Backstage's amount back; saving a new amount replaces Google's too. Added to the answer
  `budgets.hand-changed-amount`. Source: Agent proposal, 2026-12-25. Status: proposed.
- 2026-12-24 · `alerts.defaults-off-by-others` · Default recipients the plugin turned off come back when the channels
  it relied on stop working. Turned off by someone else, they are never turned back on for an adopted budget, and for
  the plugin's own budget only when no channel is on it or every one is seen and none works (a channel of another project
  is unknown, not absent); otherwise the sync says `FAILED` and asks. Source: Agent proposal from #114's review, 2026-12-24.
  Status: proposed.
- 2026-12-25 · `enforcement.lift-in-shadow` · A cap the plugin really applied is lifted by calling the provider even
  when the plugin has gone back to shadow mode since: shadow mode must not keep a project stopped. Source: Agent proposal
  from #23, 2026-12-25. Status: proposed.
- 2026-12-25 · `enforcement.after-lift` · A lift holds, for the month of the cap and the month it is made in, until the
  cap amount (threshold × (1 + margin)) is raised above what it was when the lift was asked; once a lift is asked, no `enforce` is
  sent again for that cap; no cap is lifted automatically at a month change. Source: Agent proposal from #23,
  2026-12-25. Status: proposed.
- 2026-12-25 · `enforcement.limits` · Defaults: the billing export a cap is decided on holds a row exported within 24
  hours; at most 5 provider calls per run; 5 attempts per cap; a lift by a project owner (configure access) as well as by
  FinOps (spec §4.1), except where the environment is `hard_admin_only` or cannot be read (FinOps only). Source: Agent
  proposal from #23, 2026-12-25. Status: proposed.
- 2026-12-25 · `enforcement.webhook-contract` · The webhook is called only at a public address (no private endpoint, no
  HTTP proxy), on an allowed host, and signed with HMAC-SHA-256 besides the optional bearer of ADR 0003. An added
  provider's id starts with `custom-`. Source: Agent proposal from #23, 2026-12-25. Status: proposed.
- 2026-12-25 · `enforcement.environment` · A hard cap is applied only when gcp-core's inventory gives the project, at
  the moment of the decision, the environment its policy was saved in, and that environment allows a hard cap; the
  stored margin is used only while today's maximum accepts it (`enforcement.moved-limits`). Source: Agent proposal from the review of #122, 2026-12-25. Status:
  proposed.
- 2026-12-25 · `enforcement.lift-unconfirmed` · A lift that was asked and not confirmed reads as such, never as
  enforced; it is asked again with the same id, up to 5 times, and holds back a new cap, which is logged, shown and
  mailed. Source: Agent proposal from the second review of #122, 2026-12-25. Status: proposed.
- 2026-12-25 · `enforcement.moved-limits` · No cap at an amount the owner did not confirm under today's limits: a
  margin above the maximum, or for a policy not saved by FinOps an amount below the minimum or an environment turned
  `hard_admin_only`, needs a new save; a lowered ceiling changes nothing. Source: Agent proposal from the second review
  of #122, 2026-12-25. Status: proposed.
- 2026-12-27 · `enforcement.lift-covers-raise` · A person who asks a lift again, while the cap is in force, covers the
  amount saved at that moment; the job's own retries never widen what a lift covers, and a release, which asks for no
  lift, does not either (#154). Proposed for the job's retries only; the rest is answered: `enforcement.cap-rules`.
  Source: Agent proposal. Status: proposed.
- 2026-12-26 · `enforcement.lift-reason` · The page asks why before a lift and records it; the route takes the reason but
  does not require it, so that a script of today keeps working (#149). Source: Agent proposal. Status: proposed.
- 2026-12-26 · `budget-file.cap-merge-details` · How the cap waits for the merge (`budget-file.cap-merge`): the whole cap
  setting waits (mode, budget amount, margin); a newer save that is soft, or the cap in force, cancels the requests
  still out, whose merge applies nothing; otherwise an older request applies what it carried at its merge; a closed
  request is read again and applies if merged; a merged request supersedes, for good, every one proposed before it; a file that differs is never applied;
  shadow mode tells the saved cap; with the wait off a cap that waited applies and one refused in Git does not until
  the next save; a `capEnforcement` note carries no date (#96). Cancelled and refused requests are answered:
  `enforcement.cap-rules`. Source: Agent proposal, 2026-12-26. Status: proposed.
- 2026-12-25 · `budget-file.schema-version` · The budget file keeps `schemaVersion` 1 when an optional field is added
  (`alertContacts`): old files stay valid, and an adopter updates their copy of the schema before the field is used.
  Source: Agent proposal of #99, 2026-12-25. Status: proposed.
- 2026-12-25 · `alerts.contacts-gitops-typed-here` · Only an address typed while `mutationMode` is `gitops`, where the
  form says that it goes to Git, is written to a budget file; one typed in `api` mode is not. Source: Agent proposal of
  #99, 2026-12-25. Status: proposed.
- 2026-12-25 · `alerts.contacts-gitops-switch` · Alert contacts in `gitops` mode need their own key,
  `alerts.contacts.writeToGit`, off by default, because the effect is a permanent publication in Git and
  `allowedDomains` may already be set. Source: Agent proposal from the review of #123, 2026-12-25. Status: proposed.
- `requests.decisions` (#21). Who may decide, and what an approval is. Proposed: `gcp.spend.admin.manage`; a
  rejection needs a reason; an approval may set another amount and a last day, and is saved like any change (a hard cap
  waits for its merge); a policy saved since the approval is left alone at its end. Deciding one's own request and what
  comes back are answered: `approvals.self-approval`, `requests.exception-end`. Source: Agent proposal, 2026-12-27.
  Status: proposed.
- `requests.following-exceptions` (#21). An exception approved while another still runs: the last one given applies,
  and when the last that runs ends, what applied before the first comes back; an approval without a last day, or a
  save by a person, ends this. Proposed. Source: Agent proposal from the review of #155, 2026-12-27. Status: proposed.
- `requests.cap-return-notice` (#21). A hard cap that comes back is told to FinOps and the requester in the approval
  mail and `exceptions.capReturnReminderDays` (3) days before; `exceptions.maxDays` (366) limits the last day.
  Proposed (the notice 3 days before is answered: `requests.exception-end`). Source: Agent proposal from the review of #155, 2026-12-27. Status: proposed.
- `requests.settled` (#160). A request FinOps already settled is closed without approving or refusing it, and never
  in silence. The requester is mailed "closed: the policy in force already gives it" only when that is so (same cap
  mode, at least the threshold asked, a hard cap stopping no sooner, nothing that ends on a day, no cap stopping the
  project); otherwise closing needs a reason, mailed and shown under "My requests", as for a rejection. Proposed. Source: Agent proposal, 2026-12-28. Status: proposed.
