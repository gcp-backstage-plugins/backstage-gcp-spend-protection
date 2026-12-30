# Changelog

For adopters. There is no release yet: you install a commit of `master` (README › Install), so changes are listed by
the date they reached `master` (UTC). The plugin has not been tried on a real billing account.

## Before you upgrade

Whatever the commit you come from:

- **Move the `gcp-core` lines** of your `resolutions` with the plugin's (`ccdc6f6`), `gcp-core-backend` included
  ([Install from GitHub](HOW_TO_INTEGRATE.md#install-from-github)).
- **Upgrade every backend instance together.** An older instance next to a newer one writes days in UTC, rewrites a
  whole budget or a whole notification rule.
- **Migrations** are additive and run when the backend starts. An older version started on a database that holds a newer
  one stops **the whole Backstage backend**, every plugin with it: read [To go back](#to-go-back) first.
- **Start in simulation** (`mode: shadow`), then on a test project. Nothing is enforced by default.

### To go back

> [!WARNING]
> **Going back to a version without `20261231000000_cap_gate.js` applies every saved hard cap at once, the ones refused
> in Git included.** Merge, or save back what waits or was refused, before you go back.

1. **Remove every cap first.** With `gitops.writeHardCap`, a soft save only takes effect once merged, so do not stop
   at the save:
   - lift what is applied, or have FinOps release it where a machine cannot be started again, and wait until no project
     says `lift not confirmed`
     ([Going back to an earlier version](HOW_TO_INTEGRATE.md#going-back-to-an-earlier-version));
   - save each project with a hard cap as a soft cap;
   - merge each change request, and wait until no project says `waits for merge`, `not applied` or `file differs`. Or
     set `writeHardCap: false` and restart: what waits then applies at once; save again any project that says
     `not applied`;
   - let a run of `enforce-caps` pass (every two hours by default);
   - **check at Google** (Cloud Billing › Budgets & alerts, or `gcloud billing budgets list`): no budget whose name
     starts with `spend-cap ` of this installation still has a spend cap configured, and no project says
     `a cap is still armed at Google`. Those caps stay armed at Google whatever version runs.
2. Turn `disableDefaultRecipients` off on the projects that have it, and let them sync.
3. Note the amounts changed in Google: an older version writes the saved amount over them. Going back before #155, note
   too the approvals with a last day still to come: the older version ends none, undo them by hand. On the plugin's
   database:

   ```sql
   SELECT project_id, approved_threshold, approved_cap_mode, expires_on
     FROM spend_request_decisions WHERE expires_on IS NOT NULL AND expired_at IS NULL;
   ```

   Going back before #160 (to `2e22c22`): nothing to undo in the database. Requests closed as settled stay closed, and
   the older page shows them as `SETTLED` under "My requests", with the reason where one was given.

4. Stop every backend instance. With the files of the version you leave, undo, **newest first**, each migration the
   older version does not have, one command each, from the root of your application (the plugin's database is
   `backstage_plugin_gcp-spend-protection` by default):

   ```sh
   npx knex migrate:down <file>.js --client pg --connection "$SPEND_DATABASE_URL" \
     --migrations-directory node_modules/@gcp-backstage/backstage-plugin-gcp-spend-protection-backend/migrations \
     --migrations-table-name spend_knex_migrations
   ```

   | Migration | Came with | Undoing it forgets |
   |---|---|---|
   | `20270102000000_decision_mail_written.js` | Next | when each held mail was written; an older version sends it as written |
   | `20270101000000_request_decisions.js` | #155 | the amounts and last days of the approvals: none ends by itself after it |
   | `20261231010000_workload_restore_errors.js` | #150 | why a stopped resource could not be restored |
   | `20261231000000_cap_gate.js` | #141 | what waits or was refused: **the older version applies every saved cap at once** |
   | `20261230000000_budget_amounts.js` | #127 | what was written to Google and the noted differences |
   | `20261229010000_workload_stops.js` | #129 | **the saved state of what was stopped**: restore by hand what is not restored |
   | `20261229000000_native_spend_caps.js` | #128 | which Google spend caps the plugin armed |
   | `20261228000000_alert_contacts_git.js` | #123 | which addresses may go to Git |
   | `20261227000000_spend_caps.js` | #122 | the caps and their history |
   | `20261226000000_budget_creations.js` | #118 | the proof that a budget is the plugin's |
   | `20261225000000_alert_recipients.js` | #114 | the existing channels named and the default recipients switch |
   | `20261224000000_alert_channels.js` | #106 | which channels the plugin created |
   | `20261223000000_alert_contacts.js` | #106 | the alert contacts |

   Older migrations (`20261209…` to `20261215…`) come with the first versions and are undone the same way.

5. Start the older version. To go back to a version that counted days in UTC, see also the statement in
   [the playbook](HOW_TO_INTEGRATE.md#phase-6-verify-in-shadow-mode).

## Next

### Changed

- **One may decide their own exception request** (approve, reject or close it as settled), with
  `gcp.spend.admin.manage` and the same explicit decision. The audit row says `ownRequest`, "My requests" says "Your own
  decision.", and the other `notifications.finopsRecipients` are mailed. The refusal `403 OWN_REQUEST` is gone (#21).

### Fixed

- In shadow mode, `GET /v1/projects` says what the first live runs would stop: `whenLive` (`stops`,
  `stops_once_merged`, or `unknown` with its reason), and for FinOps a `live` summary that says "nothing would be
  stopped" only when nothing is unknown.
- A mail held in shadow mode, or by a provider that failed, says what holds when it leaves: the shadow mode of that
  moment, and, where the policy was saved again since, the policy of the day instead of the old amounts.

### To do when you upgrade

- **Check who holds `gcp.spend.admin.manage`**: its holders can now raise their own budget without a second person (#21).
- **Before leaving shadow mode**, read [The day you leave shadow mode](HOW_TO_INTEGRATE.md#the-day-you-leave-shadow-mode).
- **One migration** runs at start: `20270102000000_decision_mail_written.js`.

## 2026-12-28

### Added

- **Already settled**, a third choice on a waiting request: closes it without approving or refusing, for those FinOps
  settled by saving the policy. The queue suggests it where the policy in force already gives what was asked; otherwise
  a reason is needed. The requester is
  always mailed. New route `POST /v1/admin/exceptions/:id/settle`, new request status `SETTLED` (#160).
- The drawer says under the field the amount it read (#158).
- FinOps approves or rejects the exception requests on the page or through `/v1/admin/exceptions`: another amount and a
  last day if need be, a reason to reject, never one's own request (changed since: see Next); the requester is mailed
  (#21).
- `exceptions.capReturnReminderDays` (3) and `exceptions.maxDays` (366): a hard cap that comes back with the end of an
  exception is told to FinOps and the requester in the approval mail and again before the day (#21).
- No e-mail address in the logs, also inside the text of a mail provider (#21).

### Changed

- An amount with three digits after the point (`1.000`) is refused in the fields of `/gcp-spend`, with what to write
  (#21).
- **Ask to lift again** spends none of the job's tries, pushes none back, and after the 7 days of a start that fails
  still tries once (#157).

### Fixed

- **Refresh**, and a policy saved in the drawer, read the queue of requests again (#160).
- Addresses encoded twice (`%2540`) or written with a full-width `@` are removed from the logs (#158).
- **Ask to lift again** tries at once what waited for a later retry (`askedByPerson` in the context of `liftCap`);
  a lift that ends names what runs again, also after a try that was never recorded; the card says beside **Release**
  that a cap raised meanwhile can apply again (#156).

### To do when you upgrade

From `c0fa991`, with what is under 2026-12-27. From `2e22c22`, only what is marked #160 is new: **no migration and no new
key**.

- **Who decides.** Whoever holds `gcp.spend.admin.manage` now lists, approves and rejects exception requests, the ones
  already pending included, never their own (**their own too from the version under Next**). No new Backstage or Google Cloud permission: check who holds this one
  ([IAM](docs/iam-permissions.md#backstage-permissions-permission-framework)) (#155).
- **No new key is required.** `exceptions.capReturnReminderDays` (3) and `exceptions.maxDays` (366) have defaults (#155).
- **Expect old requests under "Requests to decide".** A request FinOps settled by saving the policy is still pending,
  from `c0fa991` as from `2e22c22`. Close each with **Already settled** (#160): the policy stays as it is, and the
  requester is mailed, in one of two ways:
  - the policy in force gives what was asked (same cap mode, a threshold at least the one asked, a hard cap stopping no
    sooner, nothing that ends on a day, no cap stopping the project): the card says so, no reason is asked, and the mail
    says the policy in force already gives it;
  - otherwise a reason is required: the mail says the request is closed without approving it, with that reason, which
    the requester also reads under "My requests".

  **Reject** would mail that the request is refused; **Approve** asks you to confirm "over the policy saved since this
  request" and saves what you approve over it (#155).
- **New mails**, through gcp-core notifications (#155):
  - the decision, to the requester;
  - a later exception that replaces one still running, to the requester of the earlier one;
  - where an approval with a last day ends with a hard cap coming back, the approval mail also goes to FinOps
    (`notifications.finopsRecipients`), and both are told again 3 days before;
  - the end of an exception, to its requester;
  - a request closed as already settled, to its requester (#160);
  - a released cap, to FinOps.
- **Mails of decisions made while gcp-core logs or is in shadow mode are kept, not dropped**: they leave once it is
  live, 50 at most per `spend-notify` run (every 5 minutes), with the text written at the time (one decided while the
  plugin was in shadow mode still says so). The reminder of a returning cap waits the same way, until its day. One mail
  waits per request: a later one (replaced, ended) takes its place. **Look before going live**, on the plugin's
  database:

  ```sql
  SELECT request_id, project_id, mail_to, mail_subject
    FROM spend_request_decisions WHERE mailed_at IS NULL ORDER BY request_id;
  ```

  Mails about caps, the release included, are not kept: one that cannot leave is lost.
- **An approval with a last day changes the policy again by itself** the day after: what was there before is saved, and
  can put the project over its hard cap (#155).
- **Two migrations** run at start: `20261231010000_workload_restore_errors.js` (#150) and
  `20270101000000_request_decisions.js` (#155).
- A client of the API that lists requests may now read the status `SETTLED` (#160).
- A custom provider may read `askedByPerson` in the context of `liftCap`; it is not required to (#157).

## 2026-12-27

### Fixed

- A lift names what an earlier try left as it is, and a second lift or an answer without a report takes nothing away
  (#149).
- "The plugin cannot read or restore it" goes once a read succeeds, and a lift asked again by a person covers a cap
  raised meanwhile (#154).
- A workload stop that could not restore everything: the project takes no new cap until it is settled; every VM and
  Cloud Run service left off is named, on the page and by mail; a lift covers the cap as it was when it was asked, so a
  cap raised meanwhile applies once the project is settled (#150).

### Added

- **Lift the cap** from `/gcp-spend`: a card for each project a cap holds, with a reason, followed to its end (#149).
- `gitops.writeHardCap`, **off by default**: the budget file of a hard-cap project carries `capMode`,
  `hardCapMarginPct` and `capEnforcement`, a note of who would act that enforces nothing (#141). With it on, **a hard
  cap (new, raised, lowered, another margin, turned soft) takes effect when its change request is merged**; until then
  the previous one stays. A lift is immediate
  (the table "When a saved cap takes effect" in the [playbook](HOW_TO_INTEGRATE.md)) (#141).

### To do when you upgrade

- Before `gitops.writeHardCap: true`, copy the new `schemas/budget-file.schema.json` into your budgets repository: the
  older copy refuses the new fields. Turning it on keeps the caps already saved in force; turning it off (or moving to `api` mode)
  applies at once what **waited** for a merge; a cap **refused** in Git is not applied, the one before it stays until the
  next save (#141).
- **Workload stop:** a project whose lift could not restore everything now takes **no new cap**, Google spend caps
  included, until somebody starts what is left or FinOps releases it. The page and a mail name what is left (#150).

## 2026-12-26

### Added

- Hard cap provider `reversible-workload-stop`: stops running VMs and Cloud Run services of the projects you list, and
  restores exactly those. **Not all of them**: most VMs with a public address, managed instance groups (GKE nodes), Spot
  VMs and VMs with a local SSD stay up ([playbook](HOW_TO_INTEGRATE.md#stopping-workloads-reversible-workload-stop)) (#129).
- In `gitops` mode with gcp-core in shadow mode, the `budget-sync` job tests the token and the budget file with reads
  only, and says what no read tests (#137).

### Changed

- **Google's billing month.** A month starts and a day is cut at midnight US Pacific time, not UTC: page, pacing, caps
  and alerts of a past month (#134).

### To do when you upgrade

- The next scan reads its window again and replaces the cached days: a figure may move from one day or month to the one
  before (#134).
- Only if you use the workload stop, grant: `compute.instances.list`, `.get`, `.stop`, `.start`,
  `compute.zoneOperations.list`, `compute.addresses.list`; for Cloud Run `run.services.list`, `.get`, `.update`, and
  `iam.serviceAccounts.actAs` on the service accounts you list ([IAM](docs/iam-permissions.md)). Unused, nothing is
  granted (#129).

## 2026-12-25

### Added

- Hard caps: an extension point, the `dry-run` and signed `webhook` providers, and a lift route (#122).
- Hard cap provider `gcp-native-spend-cap`: one Google spend cap per listed service of the projects you list. It counts
  **per service**: the project total is not capped and can go well past the amount (#128).
- In `gitops` mode, alert contacts typed by owners, written to the budget file, off by default (#123).

### Changed

- **A budget made by hand** for a project no longer blocks it: the plugin makes its own next to it, and the page, the
  audit and the log say that two budgets send alerts (#127).
- **An amount changed in Google is kept**, shown and mailed to FinOps; before, the saved amount was written over it
  (#127).
- **Whoever may save a project's policy** may turn off Google's default e-mails for its budget and use an existing
  notification channel: nobody who runs the billing account is then told by e-mail that the project overspends (#127).
- A budget is never adopted by its name (#118).
- A run handles a large number of projects, and waiting syncs are told in one mail (#135).

### To do when you upgrade

- **Hard caps saved before #122 enforced nothing, and start to act** once a provider is set and the plugin is live: a
  run stops or calls for every one already past its amount. **List them before you upgrade**, on the plugin's database:

  ```sql
  SELECT project_id, environment, monthly_threshold, hard_cap_margin_pct, updated_by, updated_at
    FROM spend_project_policies WHERE cap_mode = 'HARD';
  ```

  Save as soft caps those that should not act, or stay in `mode: shadow` first: each crossing is then recorded as
  `dry_run` and nothing is called (#122).
- **Live before 2026-12-22:** set `gcpCore.shadowMode: false` next to `gcpSpendProtection.mode: active`, or budget writes
  stop: gcp-core 0.2.0 starts in shadow mode
  ([playbook](HOW_TO_INTEGRATE.md#going-live-and-upgrading-to-gcp-core-020)) (#94).
- **`gitops`:** a rule of your budgets repository on commit messages must allow the `Gcp-Core-Request: <random id>`
  line that gcp-core adds.
- A budget recorded before #118 has no proof of where it comes from: name it in `budgets.adopt` (the backend log and the
  Project spend page give the lines) or ask for a second one with `budgets.allowSecond`
  ([playbook](HOW_TO_INTEGRATE.md#budgets-that-already-exist)).
- A project whose sync was `PENDING` or `FAILED` still has its saved amount to write, **over an amount changed in
  Google**: note those amounts before you upgrade (#127).
- Only if you use Google spend caps, grant on each project that may be capped: `resourcemanager.projects.get`,
  `billing.resourcebudgets.read`, `.write`, `.configureSpendCap` (#128). The `webhook` and `dry-run` providers need no
  new permission.

## 2026-12-24

### Added

- Alert contacts in `api` mode: owners type e-mail addresses, the plugin manages the notification channels, off until
  `alerts.contacts` is set (#106). Existing channels and the switch of the default recipients (#114).
- Install from GitHub, pinned to a commit (#107).

### Changed

- The screens are drawn with `@backstage/ui`, with statuses in plain words and links to the console (#103, #116).

### To do when you upgrade

- The screens use `@backstage/ui`: in an older or hand-made application, add it to `packages/app` and import
  `@backstage/ui/css/styles.css` once, or they render without colours or spacing
  ([playbook, step 4](HOW_TO_INTEGRATE.md#phase-4-install-and-configure-the-backstage-packages)) (#103).
- Only if you set `alerts.contacts`, grant on the channel project `monitoring.notificationChannels.create`, `.delete`,
  `.get`, `.list` (#106).

## Up to 2026-12-23

The first state of the plugin: pacing and growth alerts, budget notifications over Pub/Sub, self-service thresholds
within the environment's guardrails, Cloud Billing budgets or `gitops` budget files. One permission to check if you
come from before 2026-12-14: with `mutationMode: gitops` and `pubsub.enabled`, the backend needs
`billing.budgets.list` on the billing account (`pubsub.verifyBudget`, on by default).
