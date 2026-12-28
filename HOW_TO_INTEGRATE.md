# How to integrate backstage-gcp-spend-protection into your Backstage

> **Status: skeleton, pre-alpha.** The structure and the checks below are stable; what depends on code not written
> yet is marked `🚧 Planned (LOT-00N)`. Nothing in this playbook may be filled in from memory: each lot
> ([docs/LOTS.md](docs/LOTS.md)) adds its part and cites its sources.

This is a playbook for a **human platform engineer** and for a **coding agent** working on their behalf, in the
repository of the company that owns the Backstage instance and the Cloud Billing account. Follow the phases in order.
Each step has the same shape: **Inputs**, **Do**, **Outputs**, **Stop and ask the operator if**.

Rules for the agent, all phases:

- You are in the **adopter's** repository, not in this one. Write only files the step names, on a branch, in a draft PR.
- Never write a credential (key, token, service-account JSON) in a file, a PR, a comment or a log. Google access is
  ADC or workload identity federation; other secrets come from environment variables (`${VAR}`).
- Never guess a billing account, a project id, an environment name or a service account: read it, or ask.
- **Keep `gcpSpendProtection.mode: shadow`** until phase 6 is green and the operator says otherwise. Never configure
  billing account unlinking: the plugin does not offer it, on purpose (spec §5.3).
- Keep a short log of what you found and decided; phase 7 reports from it.

## Overview

| Phase | Goal                                         | Main output                                              |
| ----- | -------------------------------------------- | -------------------------------------------------------- |
| 0     | Prerequisites are met                        | A go / no-go from the operator                           |
| 1     | Inspect the target infrastructure            | A written inventory (no files in the repo yet)           |
| 2     | Provision the billing signals (IaC)          | Billing export, Pub/Sub topic and OIDC push subscription |
| 3     | Grant least-privilege IAM                    | Bindings from `templates/terraform/`                     |
| 4     | Install and configure the Backstage packages | Backend and frontend wired, `app-config` filled          |
| 5     | CI jobs (GitOps mode only)                   | Jobs from `templates/ci/`                                |
| 6     | Verify, in shadow mode                       | A checklist, all green or explained                      |
| 7     | Report upstream                              | Issues for every gap found                               |

## Phase 0. Prerequisites

- Backstage on the **New Backend System**, release close to `backstage.json` of this repository (1.57.4).
- **gcp-core** installed and configured (project access resolver, BigQuery reader, GitOps and ITSM if used): see the
  gcp-core repository's own playbook.
- PostgreSQL as the Backstage database (SQLite is not supported).
- **Stop and ask** if any of these is missing: the plugin cannot scope projects without gcp-core.

## Phase 1. Inspect the target infrastructure

1. **Billing account**: its id and currency (amounts are never converted). Whether it is a reseller account: native
   spend caps are not available to reseller accounts (ADR 0003). **Stop and ask** for the id; never read it from a
   screenshot or guess it.
2. **Billing export**: is the _standard usage cost_ export to BigQuery enabled, in which `<project>.<dataset>.<table>`
   and location? ([Set up export](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-setup)).
3. **Environments**: which environment names the company uses and how gcp-core resolves a project's environment.
   They become the keys of `gcpSpendProtection.environments`.
4. **Write path**: budgets changed directly through the API (`mutationMode: api`) or through merge requests to the IaC
   repository (`mutationMode: gitops`, needs gcp-core GitOps)? **Stop and ask.**
5. **ITSM** (Jira Data Center, Jira Cloud, GitLab or GitHub issues, webhook) for exception approvals and enforcement
   records, through gcp-core.

## Phase 2. Provision the billing signals (IaC, in the adopter's landing zone)

- A Pub/Sub topic for budget notifications, and a **push subscription with OIDC authentication** to
  `https://<backstage-host>/api/gcp-spend-protection/v1/pubsub/budget`, with a dedicated service account and an
  explicit audience ([Authenticate push](https://docs.cloud.google.com/pubsub/docs/authenticate-push-subscriptions)).
  **Publishing on that topic is a trust boundary**: the token authenticates your subscription, not the publisher, so
  whoever may publish there is trusted for budget alerts (and for any enforcement a later lot wires to them). Put the
  topic in a project of its own with no broad role (owner, editor, Pub/Sub administrator or publisher); see
  [docs/iam-permissions.md](docs/iam-permissions.md) › "The budget topic is a trust boundary". **Stop and ask** if the
  only possible project has broad editors.
- The billing export dataset readable by the plugin's service account.
- `templates/terraform/` (`main.tf` IAM bindings, `pubsub.tf` topic, OIDC push subscription and dead-letter topic): reference snippets
  where every value is a variable; adapt names, never copy values from this repo.
- **Stop and ask** before creating anything in a shared landing zone.

### A notification topic you already have

Do not create a second one: keep it, and give the plugin a push subscription of its own on it. Each subscription of a
topic receives its own copy of every message, so what already consumes the topic keeps receiving
([Pub/Sub basics](https://docs.cloud.google.com/pubsub/docs/pubsub-basics)).

1. Set `gcpSpendProtection.pubsub.topic` to `projects/<project>/topics/<topic>`: the plugin puts it on the budgets it
   writes (`mutationMode: api`) or in the budget files (`gitops`). Without this key its budgets carry no topic.
2. In `templates/terraform/`, set `existing_topic_name` to the topic's name and `pubsub_project_id` to its project: no
   topic is created, and the OIDC push subscription, its dead-letter topic and the binding below are made for the
   existing one.
3. Grant: whoever applies that Terraform needs more than a subscription right. On the **existing topic** alone:
   `pubsub.topics.attachSubscription`, and `pubsub.topics.getIamPolicy` and `setIamPolicy` for the binding of
   `main.tf`. In the topic's **project**, where the template also creates the subscriptions, the dead-letter topic and
   a custom role: the rest of
   [docs/iam-permissions.md](docs/iam-permissions.md#applying-the-terraform), which lists every permission, its
   resource and its source. A custom role with `attachSubscription` only is refused at apply. Whoever writes a budget
   with that topic also needs `pubsub.topics.setIamPolicy` on it (the Budgets API requires it): the Backstage
   backend's service account in `mutationMode: api`, your IaC pipeline's identity in `gitops`.

If the state already created a topic with this template, setting `existing_topic_name` plans the **deletion** of that
topic. To keep it (it is the one you name, or something else uses it), first run
`terraform state rm 'google_pubsub_topic.budget[0]'` (`'google_pubsub_topic.budget'`, without `[0]`, on a state older than
this option: `terraform state list` shows which), and read the plan before you apply.

**Stop and ask** the topic's owner first, because of what sharing it means:

- everyone who can publish on the topic can write notifications the plugin trusts
  ([docs/iam-permissions.md](docs/iam-permissions.md) › "The budget topic is a trust boundary");
- every subscriber of the topic receives the notifications of the plugin's budgets: the budget's display name, which
  holds the project id, and its amounts;
- the plugin receives every message of the topic. A budget notification of a budget it cannot tie to a project is
  acknowledged and stored without an alert; a message that is not a budget notification is answered 400, so Pub/Sub redelivers it
  and, with the template's dead-letter policy, moves it to the dead-letter topic after 10 attempts. Use a topic that
  carries budget notifications only.

### Budgets that already exist

`mutationMode: api`. A budget is written only when this installation can prove where it comes from: it created it, or
`budgets.adopt` named it (both are recorded). Its name, even `gcp-spend-protection <project-id>`, is never enough. The
installation is known by a secret of its database and by `backend.baseUrl`: a copy of the database served at another URL
writes none of the original's budgets, and after a change of `backend.baseUrl` the budgets must be named in
`budgets.adopt` once.

```yaml
gcpSpendProtection:
  budgets:
    adopt:
      - projectId: <gcp-project-id>
        budget: billingAccounts/<billing-account-id>/budgets/<budget-id>
```

**A project that already has a hand-made budget doing the same job** (this project **alone**, its **whole** monthly
spend; a budget the plugin never recorded, with **nothing of the plugin**: another name and no channel the plugin
created, whatever its Pub/Sub topic, `pubsub.topic` included) gets the plugin's own budget **next to it**, and the plugin says so: **two budgets now send
alerts**, in the project's sync state on the page, once per state in the audit (`budget.two_budgets`) and in the backend
log, and in the shadow list before anything is written. The plugin never changes a budget it neither created nor
adopted. Delete the one you do not want in the console. To have the hand-made one taken over instead, name it in
`budgets.adopt` before the first sync, or later delete the plugin's and name it. A budget with a spend cap, another
currency or another Pub/Sub topic cannot be adopted; the plugin's own budget is made next to it too. A hand-made
budget added later is told at the next `budget-sync` run, in the audit and the log (when gcp-core gives the project's
number, or no budget filtered on a number needs it).

**A budget that may be the plugin's own** is not that case, so **no second one is made**: a budget the plugin recorded
but cannot prove its own (made by a version before #117, tied by a GitOps notification, or a database served at another
address), or an unrecorded budget of the project that carries the plugin's exact name
(`gcp-spend-protection <project-id>`) or a channel it created (a lost or replaced database, a budget
applied by Terraform from the plugin's file before a switch to `api`, a creation whose answer was lost). The sync says
`FAILED` and names the choice: `budgets.adopt` to have it written (not for a spend cap or another topic), or a second
budget of the plugin with `budgets.allowSecond`:

```yaml
gcpSpendProtection:
  budgets:
    allowSecond: [<gcp-project-id>] # or true, for every project
```

After a creation whose answer was lost and whose budget is not listed, nothing is created for 24 hours: it may be listed
late; `budgets.adopt`, once the console shows the budget, or `budgets.allowSecond` end the wait sooner. A sync that
waits for one of these choices is mailed to `notifications.finopsRecipients`, once per reason, in one mail for all the
projects a run finds waiting. A creation that Google refused (no permission, invalid request) is tried again at the next retry.

A budget over several projects, over the whole billing account, or on some services or labels does not stand in the way:
the plugin makes its own, and the sync state, the audit row and the shadow list name it ("alerts may also come from
budget(s) …"), as far as `budgets.list` with the project's `scope` returns it. Its e-mails reach their recipients next to
the plugin's. The plugin's own [spend cap budgets](#hard-caps), armed or disarmed, are not named: they are told apart by
their name, never written by the budget sync, and their amounts are not compared with the threshold.

**One billing account.** The plugin supports one billing account: set `gcpSpendProtection.billingAccountId`. Only that
account is read and written: in an organization with several, a budget of a project on another account is not seen,
neither named nor in the way. Without the key, a budget sync says `FAILED` with `CONFIG_INVALID` when gcp-core gives no
billing account for the project, which is the case of its Google inventory today.

**A mistake in `budgets`** (unknown key, bad value) does not stop Backstage: it stops every budget write of this plugin,
with an error in the start log, in `GET /api/gcp-spend-protection/v1/health` (`status: degraded`), on the Project spend
page and in each synced project's state, until it is corrected. An entry naming a project with no saved threshold (a
typo, or nothing saved yet) is logged at start and shown to FinOps on the page. A restart looks again at once at what
failed or was listed, and at the projects `adopt` names.

**When gcp-core cannot say.** A budget filtered by project number, when gcp-core gives no number and the listing of the
project does not confirm it, is neither written nor replaced: the sync says so and retries. When the gcp-core inventory
fails, nothing is created (and in `gitops` mode no file is proposed).

**Adoption is refused**, with the reason in the project's sync state and nothing written, when the budget does not
exist, is not on the project's billing account, does not track exactly that project, has a spend cap, or would not
measure what the plugin shows (the whole monthly spend of the project in the policy's currency): a filter on services,
labels, subaccounts or folders, a custom, quarterly or yearly period, a credit treatment other than "include all
credits", another currency, or another Pub/Sub topic. Fix the budget in the console (or keep it apart). It is also
refused while the project already has a budget of the plugin: delete the one you do not want.

**What a write changes on an adopted budget**, with an update mask naming only that
([`budgets.patch`](https://docs.cloud.google.com/billing/docs/reference/budget/rest/v1/billingAccounts.budgets/patch)):

- the amount, set to the project's saved threshold (a fixed amount replaces "last period's spend");
- the Pub/Sub topic of `pubsub.topic`, only if the budget has none;
- the alert contacts and default recipients, only as set in the plugin (the notification rule is sent whole, with
  everything read from it).

Its name, filter, period, thresholds (forecasted ones included) and other channels stay. The plugin does not add its
five thresholds: a budget without any crossed threshold in its rules reports none.

**After adoption**, a hand change to the name or thresholds stays. A filter, period or credit change added by hand
stays, the amount is then no longer written and the sync says `FAILED`; the same for another topic, except that the
amount is still written. A spend cap added by hand: nothing is written any more. On the plugin's own budget, name,
thresholds and topic are restored; its filter is never rewritten.

**An amount changed in Google is not overwritten**, on the plugin's own budget as on an adopted one. The amount is
written when the budget is created or adopted, when the saved amount (or its currency) is no longer the one last written,
and when somebody asks for it back; a save that leaves it, or puts it back before the sync, does not touch Google's. Otherwise, at the next `budget-sync` run:

- the page and the drawer show both amounts, the audit has `budget.amount_difference`, and
  `notifications.finopsRecipients` are mailed, once per amount found;
- **the plugin's pacing alerts and hard cap use Backstage's amount**; Google's alert e-mails, its Pub/Sub budget
  notifications and the budget alerts the plugin raises from those notifications follow Google's;
- **"Put Backstage's amount back"** (the drawer, or `POST
/api/gcp-spend-protection/v1/projects/<gcp-project-id>/budget/restore-amount` with `gcp.spend.project.configure` and
  configure access) writes it at the next sync; saving a new amount replaces Google's too;
- setting Google back to Backstage's amount by hand ends the difference.

The plugin never deletes a budget, and has no way to delete a policy. Removing an `adopt` entry does not give the
budget back: a budget once adopted stays recorded for the project and keeps receiving its amount.

**Before going live**, save the threshold of each project in `mode: shadow`. The project's sync state then says what
the first live write would do (`go-live would adopt budget <id>: amount 42 EUR → 500 EUR; kept: …`), would create
(naming the budgets that stay untouched next to it, and that two budgets would send alerts), or why it refuses
(`FAILED`). With `gcpCore.clients.mode: simulated` the text starts with `SIMULATED`: it comes from an empty
simulator and says nothing of your billing account. Set `gcpCore.clients.mode: google` (shadow mode stays: nothing is
written). The same text is in the `budget.sync` audit row. The list is made again every 24 hours, and
on each save. It reads Google, so shadow mode needs `billing.budgets.get` and `.list` too. A project with no saved
threshold is not listed and nothing of its budgets is written.

**Before going live, try one adoption.** Go live only if this holds on a test budget you made yourself in the Google
console: with a test project, a budget with its own name, one threshold and one e-mail channel, named in `budgets.adopt`,
the shadow list announces only the amount (and the topic), and after one live sync the console shows the new amount
while name, scope (that project alone), period, credits, thresholds and channel are as you made them. Open the budget
and read each of these; also check that no second budget appeared on the billing account. Then, with a budget over the
whole billing account in place: **does listing the budgets of a project return the global one?** Save a threshold for a
project in shadow mode and see whether it is named ("alerts may also come from …"): the API reference does not say, so
if it is not named, do not count on the plugin to tell you about it. The masked patch and the
fields the API returns are taken from its documentation and have not been tried against Google by this project.

**Upgrading** from an earlier version: a budget recorded before #117 has no proof of where it comes from, so it is not
written and no second one is made until `budgets.adopt` names it or `budgets.allowSecond` asks for a second one. At
start, the backend log and the Project spend page of a FinOps administrator list those budgets with the lines to paste
(they carry the billing account id); one with a spend cap, gone or wider than the project is left out. The sync of each
says `FAILED` at its next save. Once named it is an adopted budget: only the amount, a missing topic and the contacts
are written, so one the plugin had made itself no longer follows a change of `pubsub.topic` (change it in the console) or
gets its name and thresholds back. The same applies to a budget recorded from a GitOps notification before a switch to
`mutationMode: api`. An older backend instance still rewrites whole budgets: upgrade all instances together.

**Upgrading, the amounts.** What was `SYNCED` is taken as written: a change made in Google since is kept and shown. A
project whose sync was not (`PENDING` or `FAILED`) still has its saved amount to be written, so **its next successful
sync may overwrite an amount changed in Google**: note those amounts before upgrading. Two budgets doing the same job
are told in the audit and the log at the first `budget-sync` run, without waiting for a save.

**To go back** to a version without `20261230000000_budget_amounts.js`: it does not start on a database that holds that
migration. Stop every backend instance, then, with this version's files, undo that migration alone on the plugin's
database, and start the older version:

```sh
npx knex migrate:down 20261230000000_budget_amounts.js --client pg --connection "$SPEND_DATABASE_URL" \
  --migrations-directory node_modules/@gcp-backstage/backstage-plugin-gcp-spend-protection-backend/migrations \
  --migrations-table-name spend_knex_migrations
```

The thresholds stay. What was written and the noted differences are forgotten, and the older version **writes the saved
amount over an amount changed in Google** at the next sync of its project: save Google's amounts in Backstage first to
keep them. Upgrading again takes what is `SYNCED` as written.

## Phase 3. IAM

Grant exactly what [docs/iam-permissions.md](docs/iam-permissions.md) lists, on the resources it names, to the
Backstage backend's service account. Enforcement roles are granted only if a hard-cap provider will be used.
**Stop and ask** before any binding on the billing account. `templates/terraform/main.tf` also grants
`pubsub.topics.setIamPolicy` on the notification topic only, through a one-permission custom role, to the backend
(`mutationMode: api`) and, when `pipeline_sa_email` is set, to your IaC pipeline (`gitops`); **stop and ask** if your
organization does not allow custom roles, or if `terraform apply` refuses the role: set `budget_topic_iam_role` to the
predefined role your security team accepts (docs/iam-permissions.md), still granted on the topic only. The identities
that hold `pubsub.topics.setIamPolicy` on the topic can grant themselves the right to publish on it: keep them to
those two. In `mutationMode: gitops` with `pubsub.enabled`, the backend also needs `billing.budgets.list` on the
billing account (read only) for `pubsub.verifyBudget` (phase 5): with `mutation_mode_api = false`, the template grants
it with `roles/billing.viewer` unless `verify_budget = false` (keep that variable equal to `pubsub.verifyBudget`;
`budget_reader_role` takes a narrower custom role); **stop and ask** before that binding too.

## Phase 4. Install and configure the Backstage packages

1. Add `@gcp-backstage/backstage-plugin-gcp-spend-protection-backend` to the backend and
   `@gcp-backstage/backstage-plugin-gcp-spend-protection` to the app (`templates/backend-wiring.ts`,
   `templates/frontend-wiring.tsx`: the new frontend system feature, or `GcpSpendProtectionPage` routed at
   `/gcp-spend` in a legacy app). The packages are not published to npm yet (`docs/DECISIONS.md` ›
   `npm.publication`): consume them from GitHub
   ([Install from GitHub](#install-from-github)). The backend needs PostgreSQL (its Knex
   migrations run on start), the catalog (the signed-in user's e-mail is read from `spec.profile.email`) and the
   gcp-core service (`gcpCoreServiceRef`; without `gcpCore` config it is fully simulated).
2. Grant the Backstage permissions of [docs/iam-permissions.md](docs/iam-permissions.md) › Backstage permissions in
   the company's permission policy. **Stop and ask** who gets `gcp.spend.admin.manage`.
3. Copy the keys you need from `templates/app-config.example.yaml` into the company's `app-config.yaml`; keep
   `mode: shadow`; read ids from environment variables.
   Booleans and numbers may come from environment variables as text: `"true"`/`"false"` in any case and decimal
   strings are accepted (gcp-core `configBoolean`/`configNumber`); any other value of a boolean or number key (`yes`,
   `1`, `1,5`, an empty string), and an unknown value of a fixed list (`mode`, `mutationMode`, `pacing.mode`,
   `allowedCapModes`), stops the backend at start with the key path, so a typo never
   switches a safeguard to a default. `enforcement` is the exception: a mistake there stops new hard caps only. A well-typed value out of range is logged by path and replaced by its default.
4. **Screens.** The frontend is built on [`@backstage/ui`](https://ui.backstage.io), a peer dependency (`^0.20.0`,
   the version of Backstage 1.57.4): the app provides the one copy. An app created with `@backstage/create-app` for
   that release already has the two lines below; an older or hand-made app adds them, otherwise the screens render
   without colours or spacing:

   ```jsonc
   // packages/app/package.json
   "dependencies": { "@backstage/ui": "^0.20.0" }
   ```

   ```ts
   // packages/app/src/index.tsx: the design tokens and base styles, once, for the whole app
   import '@backstage/ui/css/styles.css';
   ```

### Alert contacts (optional)

In `mutationMode: gitops` they work differently: see [Alert contacts in gitops mode](#alert-contacts-in-gitops-mode).
The rest of this section is about `mutationMode: api`. Project owners type e-mail addresses in the policy form; the plugin creates the Cloud Monitoring e-mail channels and
links them to the project's budget, next to the default billing recipients (the billing account administrators and
users), which keep receiving the alerts unless they are disabled for a project (below).

**Stop and ask** the operator for:

- the **channel project** (`alerts.contacts.channelProject`, Monitoring API enabled). Several Backstage
  deployments may share it: each deletes only the channels it created itself;
- the **accepted domains** (`alerts.contacts.allowedDomains`): whoever holds `gcp.spend.project.configure` on a
  project can have any address of these domains receive that budget's e-mails, without its owner's consent. Keep the
  list to the company's own domains. Empty, nothing is accepted and the form has no contact field;
- the IAM binding on the channel project (`alert_channel_project_id` in `templates/terraform/main.tf`).

What to know:

- At most 5 e-mail channels per budget (Budgets API), those added outside the plugin included. The plugin keeps the
  channels it did not add, and the rule's other settings.
- A channel somebody made by hand for an address is reused. No channel is ever changed, and the plugin deletes only
  the channels it created itself: their ids are in its database, and they carry an installation label derived from a
  secret of that database and `backend.baseUrl`. When only one of the two proves it (database restored from before the
  channel was created, `backend.baseUrl` changed, copy of the database served at another address), the channel is kept
  and named in a warning of the `budget-sync` job (`channelsKept` in its summary): delete it by hand once no budget or
  alerting policy uses it. After a `backend.baseUrl` change, new channels replace the old ones on the budgets at their
  next sync. A copy of the database served at the **same** `backend.baseUrl` is the same installation: give a test copy
  its own.
- A channel an alerting policy uses is not deleted by Monitoring (asked again a day later). A budget on a billing
  account the plugin does not know cannot be seen: do not link the plugin's channels there by hand.
- A channel is found again by its recorded id, not by the address Google reads back (it may be partial). A channel made
  by hand whose address cannot be read is not reused: the plugin creates its own, once.
- A budget with a spend cap is never written ("Budgets that already exist"): the sync reports it (`FAILED`) and
  creates no channel.
- A channel problem (quota, permission) leaves the budget's channels as they were, still writes the amount, and shows
  the sync `FAILED`, retried.
- In shadow mode nothing is created or linked. Contacts apply at the project's next budget sync, that is when its
  policy is saved; a domain you remove stops receiving at that moment too.
- Removing the `alerts.contacts` keys, or moving to `gitops`, leaves the linked channels on the budgets: the plugin no
  longer manages them. An address typed in `api` mode is never written to Git after a move to `gitops`: it has to be
  typed again there.
- The form shows a channel as not verified or disabled when Monitoring says so (it then receives nothing). The
  official pages read do not say that e-mail channels need verification.
- A recipient without a billing or project viewer role gets the e-mail but cannot open the budget.
- Upgrade every backend instance together: an older one rewrites a budget's whole notification rule.

#### Existing channels, and no default recipients

Whoever may save the project's policy (`gcp.spend.project.configure`) may use both (`docs/DECISIONS.md` ›
`alerts.recipients-and-channels-access`).

- **Existing channels.** Whoever may save the project's policy (`gcp.spend.project.configure`) can refer to e-mail
  channels that already exist, by name (`alertChannels`,
  `projects/<channelProject>/notificationChannels/<id>`). Only channels of the channel project are accepted, so no other
  IAM grant is needed; a channel the plugin created is refused (add its address instead), and so is one whose address is
  not of an accepted domain or cannot be read. A referred channel is linked and unlinked, never changed nor deleted, and
  its address is never shown. It counts in the 5 of a budget. One that is deleted, or no longer allowed, is left out and
  the sync says `FAILED`. Anyone who knows the name of such a channel can have it receive their project's budget
  e-mails: keep in the channel project only channels that may.
- **No default recipients.** `disableDefaultRecipients` (whoever may save the project's policy) stops the e-mails to
  the billing account administrators and users: **nobody who runs the billing account is then told by e-mail that the
  project overspends**. The drawer says so, each change is audited (`alerts.default_recipients.disable` / `enable`), and
  the project list shows `default recipients off`
  ([`disableDefaultIamRecipients`](https://docs.cloud.google.com/billing/docs/reference/budget/rest/v1/billingAccounts.budgets#NotificationsRule)).
  It is refused without a contact or channel that can work, and the same reference asks that a budget with thresholds
  keeps at least one e-mail option. The plugin writes it only while one of the project's channels exists, is enabled and
  is not `UNVERIFIED`. Removing the last contact and channel removes the wish too.
- **Turned off by someone else** (in the console, by another tool): the plugin did not do it and does not take it over,
  even if somebody asks for the same later on an adopted budget. When it knows no alert recipient of that budget that
  works:

  - on an **adopted** budget (`budgets.adopt`) it never turns them back on;
  - on a budget **it created**, it turns them back on only when it is sure no one is left: the budget has no channel, or
    every channel on it is an e-mail channel of the channel project and none works. A channel it cannot see (another
    project) is unknown, not absent: it leaves them off.

  Where it leaves them off, the sync says `FAILED` and asks you to choose: turn them back on in the console, or add a
  contact or channel that works. A budget with no contact and no channel set in the plugin is only looked at when its
  project is synced (a save, a restart that names it). This rule is the plugin's proposal.

- **What the plugin turned off never stays off with nobody else to alert.** Each `budget-sync` run compares, saved or not, what the budget of
  each project with contacts or channels really carries with what is wanted: a channel unlinked in the console, or
  dropped by an instance of an older version, is linked again. When none of the channels the plugin relied on works (deleted, disabled, not verified),
  when Monitoring cannot be read, or once `alerts.contacts` is removed, the defaults come back, the sync says `FAILED`
  with the reason, and they are disabled again at a retry once a channel works. A budget or a Monitoring that cannot be
  read is `FAILED`, never `SYNCED`. Between a change made outside the plugin and the next run
  (`budgetSync.scheduleCron`) the budget and its state still read as before. The check costs one listing of the
  channels and one of each billing account's budgets per run. A project that cannot be read or checked is said in the
  log with its id, and the run goes on with the others.
- **What the plugin cannot see or write.** A mailbox that bounces or is not read looks like a working channel. In
  shadow mode (a difference is only logged), with `mutationMode: gitops`, or with the backend stopped, the budget is
  not written: save every project with `disableDefaultRecipients: false` and let it sync **before** switching to any of
  these, or before rolling back.
- **Rolling back.** An older version does not start on a database that holds this version's migration
  (`20261225000000_alert_recipients.js`): with this version's files, run its `down` (Knex, table
  `spend_knex_migrations`) before starting the older one. The `down` forgets the referred channels and the choice to
  disable the defaults.

### Alert contacts in gitops mode

With `mutationMode: gitops`, `alerts.contacts.writeToGit: true` and a non-empty `alerts.contacts.allowedDomains`,
project owners type e-mail addresses in the policy form (`channelProject` is not used). `writeToGit` is off by default:
accepted domains alone publish nothing, and the backend says at start that the option exists. The plugin creates no channel and needs no new permission: it writes
the addresses in the optional `alertContacts` field of the project's budget file (1 to 5, unique), and your Terraform
creates the channels. Existing channels and the default recipients switch are not offered in this mode.

**Stop and ask** the operator before you set `writeToGit`:

- **the addresses are written to the Git repository** of the budget files: everyone who can read it sees them, and its
  history keeps them after a removal. The form says so to whoever types them;
- as in `api` mode, whoever holds `gcp.spend.project.configure` on a project can type any address of these domains,
  without its owner's consent.

**Upgrade before you set them**, in this order: (1) copy the new `schemas/budget-file.schema.json` into the budgets
repository (the old copy refuses a file with `alertContacts`); (2) update `templates/terraform/budgets.tf` in your
pipeline, set `budget_alert_channel_project_id` (Monitoring API enabled) and grant the pipeline the channel role there
(`docs/iam-permissions.md`; `main.tf` does it with `alert_channel_project_id` and `pipeline_sa_email`); (3) set
`writeToGit: true` and the domains. Files written before stay valid, and `schemaVersion` stays 1.

What to know:

- A budget takes at most 5 e-mail channels, those your Terraform or a person added to it included: the plugin does not
  see those, so it can accept 5 addresses that the apply then refuses.
- The channels of `budgets.tf` are one per distinct address, keyed by a hash so that plans and logs do not print it.
  The address is in the files and in the Terraform state.
- A change of the contacts is a change request like a change of the amount: it applies once merged. While one is open,
  the next change waits.
- A domain you remove, emptying the list, or `writeToGit: false`, takes the addresses out of the file at the project's
  next save: the change request shows the removal.
- Saving contacts here replaces the list kept from `api` mode, if any; the form says how many.

### Install from GitHub

The packages are not on npm yet: your application takes them from this repository, pinned to a commit (SUITE.md §2,
[how gcp-core does it](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/master/docs/adr/0004-distribution-as-git-dependency.md)).
Yarn clones the repository, installs it and builds each package, once per commit.

**Inputs**: an application on **Yarn 4** (what `@backstage/create-app` makes) and **Node `^24.15.0 || ^26.13.0`**;
`git`, and access to `github.com` from the machines that install; `<sha>`, the full commit of this repository you
install (a commit of `master`, or the one of the pull request you were asked to try).

**Before you install**, in the adopter's application:

- **Backstage release.** `npx @backstage/create-app@0.9.5` (Backstage 1.58) makes an application that builds as it is.
  On Backstage 1.57, new (`create-app@0.9.4`) or existing, add one line to the root `resolutions`:

  ```json
      "@backstage/cli": "0.37.0",
  ```

  Without it, `yarn build:all` or `yarn start` can stop, with or without this plugin, with `TypeError: Cannot read
properties of undefined (reading 'join')` at `cmd.path.join` in `CliInitializer`: the application resolved
  `@backstage/cli-module-*` releases that the 0.36 CLI cannot load. Remove the line when you move to 1.58.

- **`git`** is needed wherever `yarn install` runs, the image build included: in `packages/backend/Dockerfile` of a new
  application, add `git ca-certificates` to the `apt-get install` line, else the image build stops (`spawn git ENOENT`).
- **First install.** Yarn builds each package from its repository and prints nothing meanwhile: allow several minutes.
- **PostgreSQL** as the database (a new 1.57 application comes with SQLite, which the plugin does not support; a new
  1.58 one with `embedded-postgres`). In `app-config.yaml`, for your own server:

  ```yaml
  backend:
    database:
      client: pg
      connection:
        host: ${POSTGRES_HOST}
        port: ${POSTGRES_PORT}
        user: ${POSTGRES_USER}
        password: ${POSTGRES_PASSWORD}
  ```

- **`ldapts` 9.3.11** (a dependency of gcp-core) was published on 2026-12-22. A Yarn that holds back young releases
  (`npmMinimalAgeGate`; `create-app` sets `3d`) refuses it until that delay has passed (2026-12-25 with 3 days,
  2026-12-29 with 7). Until then, add `'ldapts@9.3.11'` to `npmPreapprovedPackages` in `.yarnrc.yml`.

1. In the **root** `package.json`, add these lines to `resolutions` (keep yours). The packages refer to each other by
   version numbers that no registry has; without these lines `yarn install` fails on the first missing one. The
   gcp-core commit must be the one of the root `package.json` of this repository at `<sha>`. With several plugins of
   the suite whose commits pin different gcp-core commits, use the newest of those gcp-core commits on every gcp-core
   line:

```json
  "resolutions": {
    "@gcp-backstage/backstage-plugin-gcp-core-common": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-common&commit=a09edd3227109f207fcc7e72d24ff2f1cf2a8817",
    "@gcp-backstage/backstage-plugin-gcp-core-node": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-node&commit=a09edd3227109f207fcc7e72d24ff2f1cf2a8817",
    "@gcp-backstage/backstage-plugin-gcp-core-react": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-react&commit=a09edd3227109f207fcc7e72d24ff2f1cf2a8817",
    "@gcp-backstage/backstage-plugin-gcp-core-backend": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-backend&commit=a09edd3227109f207fcc7e72d24ff2f1cf2a8817",
    "@gcp-backstage/backstage-plugin-gcp-spend-protection": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection.git#workspace=@gcp-backstage/backstage-plugin-gcp-spend-protection&commit=<sha>",
    "@gcp-backstage/backstage-plugin-gcp-spend-protection-backend": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection.git#workspace=@gcp-backstage/backstage-plugin-gcp-spend-protection-backend&commit=<sha>",
    "@gcp-backstage/backstage-plugin-gcp-spend-protection-common": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection.git#workspace=@gcp-backstage/backstage-plugin-gcp-spend-protection-common&commit=<sha>",
    "@gcp-backstage/backstage-plugin-gcp-spend-protection-node": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection.git#workspace=@gcp-backstage/backstage-plugin-gcp-spend-protection-node&commit=<sha>"
  }
```

2. In `packages/backend/package.json`, add to `dependencies`:

```json
    "@gcp-backstage/backstage-plugin-gcp-core-backend": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-core.git#workspace=@gcp-backstage/backstage-plugin-gcp-core-backend&commit=a09edd3227109f207fcc7e72d24ff2f1cf2a8817",
    "@gcp-backstage/backstage-plugin-gcp-spend-protection-backend": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection.git#workspace=@gcp-backstage/backstage-plugin-gcp-spend-protection-backend&commit=<sha>"
```

3. In `packages/app/package.json`, add to `dependencies`:

```json
    "@gcp-backstage/backstage-plugin-gcp-spend-protection": "git+https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection.git#workspace=@gcp-backstage/backstage-plugin-gcp-spend-protection&commit=<sha>"
```

4. Wire the backend, in `packages/backend/src/index.ts` (a dependency alone loads nothing there):

   ```ts
   backend.add(import('@gcp-backstage/backstage-plugin-gcp-core-backend'));
   backend.add(
     import('@gcp-backstage/backstage-plugin-gcp-spend-protection-backend'),
   );
   // gcp-core-backend: once, also when another plugin of the suite already asked for it
   ```

   The frontend needs no code when `app.packages` is `all`, else see
   [`templates/frontend-wiring.tsx`](templates/frontend-wiring.tsx).

5. From the root: `yarn install`, then `yarn tsc`, `yarn build:all` and `yarn start`. Commit the `package.json` files
   and `yarn.lock`; a CI that runs `yarn install --immutable` then installs the same commit.

**To move to a newer commit**: replace `<sha>` in every line above, copy the gcp-core lines of this repository's root
`package.json` at the new commit (and give `gcp-core-backend` the same one), run `yarn install`; database migrations run when the backend starts.

| What you see                                                                                    | What to do                                                                 |
| ----------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `yarn install`: a `@gcp-backstage/…` package is not found on the registry (`404`)               | A line of step 1 is missing: add the one for the package the message names |
| `yarn install`: `Packing … failed`, and in the log file Yarn names, `Node … does not satisfy …` | Install and build with a Node of the range above                           |
| `yarn install`: `Packing … failed`, and in that log, `prepack-git: the build of … failed`       | The errors are above that line; check the commit you pinned passed CI      |

**To try it without cloud access**: configure PostgreSQL (above) and copy `templates/app-config.example.yaml` as it is, with `mode: shadow`: no
`gcpCore` block is needed, and the backend warns about the keys whose environment variables are unset (and logs an error
or a warning for a hard-cap provider that lacks its secret or services: nothing is capped in shadow mode). The page is at
`/gcp-spend` and answers once the signed-in user's `User` entity has `spec.profile.email`; with guest sign-in, also set
`auth.providers.guest.userEntityRef` to that entity (the guest of a new application is `user:default/guest` in
`examples/org.yaml`, with no e-mail). It lists simulated projects, with no spend.

**Outputs**: `yarn.lock` pins the commit. **Stop and ask the operator if**: the build machines cannot reach
`github.com`, or company policy forbids dependencies built at install time.

### Hard caps

A project saved with a **hard** cap asks the plugin to stop its spend once the month-to-date net cost reaches
`threshold × (1 + margin)`. **A month is the Cloud Billing month: it starts at midnight US Pacific time**
([budgets](https://docs.cloud.google.com/billing/docs/how-to/budgets)), 07:00 or 08:00 UTC. What "stop" means is an **enforcement provider**:

| `enforcement.defaultProvider`    | What it does                                                                                                                                                                                                  |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `webhook`                        | Calls your endpoint, which stops and restarts the project's workloads (contract below)                                                                                                                        |
| `dry-run`                        | Records and logs the crossing; nothing is stopped                                                                                                                                                             |
| `custom-<name>`                  | A provider your backend module adds (below); if no module adds it, nothing is capped (the log says so)                                                                                                        |
| `gcp-native-spend-cap` (default) | Arms a Google spend cap on each eligible service you list; Google pauses the service itself (below). Not available until `nativeSpendCap` names services and who may be capped                                |
| `reversible-workload-stop`       | Stops the project's running VMs and scales its Cloud Run services to zero; a lift puts back what it stopped (below). Not available until `reversibleWorkloadStop` names resource types and who may be stopped |

The page says `(not enforced)` next to a hard cap, and why in the drawer, whenever a crossing would not stop anything:
shadow mode, no billing export, simulated gcp-core clients, a provider that is not available or is a dry run, an
environment that no longer allows a hard cap, a billing export in another currency, out of date or not read yet.
Billing is never unlinked.

**What it needs**: `billingExport.enabled: true` (without it the plugin never caps), `mode: active` with gcp-core out
of shadow mode, and a provider that stops something. **Stop and ask** the operator before either.

**When it caps** (job `enforce-caps`, `enforcement.scheduleCron`, default every 2 hours): the spend is read again from
the billing export, never from a budget notification. A failed read, or an export without a row exported within
`enforcement.maxExportAgeHours` (default 24), caps nothing. The export lags real usage, so spend made after its last
row is not seen. At most `enforcement.maxCapsPerRun` providers are called per run (default 5); the rest wait for the
next one.

**The environment of the moment decides.** It is read from gcp-core's project inventory at each decision (cached by
gcp-core, `gcpCore.inventory.cacheTtlSeconds`), with the environment's policy as configured now. A cap is only applied
at the amount the owner confirmed: nothing is capped, and the page and the log say so, when the inventory does not give
the project an environment or gives another one than the policy was saved in, when the saved margin is above today's
`maxHardCapMarginPct`, or, for a policy FinOps did not save, when the amount is below today's
`minSelfServiceThreshold` or the environment became `hard_admin_only`. Save the policy again (FinOps where it says so).
Nothing is capped either when the billing export's currency is not the policy's, and **saving again does not change a
policy's currency**: it keeps the one of its first save. Set `gcpSpendProtection.currency` to the billing account's; for
a policy already saved in another one, clear it on the plugin's database
(`UPDATE spend_project_policies SET currency = NULL WHERE project_id = '<project-id>'`), then save the policy with the
amount in the new currency. A lowered self-service ceiling changes no confirmed amount
and stops nothing. The drawer warns before a save the inventory would not follow, and the backend says at start when no
project of the inventory has an environment. **With an access
resolver that takes environments from elsewhere than the inventory** (catalog annotations, say), give the inventory the
same ones (`gcpCore.inventory.environmentLabel`), or no hard cap applies.

**A mistake in `enforcement`** does not stop the backend: no new cap is applied until it is corrected, lifts keep
working, and the page and the log name the key.

**One cap per crossing.** The cap is recorded (`spend_caps`) before the provider is called. When the answer is lost
(timeout, `5xx`, a stopped replica), the page says `cap not confirmed` and the same call is made again, with the same
`capId`, up to 5 times: **the receiver has to act once per `capId`, and to ignore an `enforce` for a `capId` whose lift
it received**. A call has a deadline of 90 seconds (`timeoutSeconds` for the webhook). A refused call is retried the
same way. In shadow mode the crossing is recorded as a dry run and no provider is called; switching to `active` applies
it. A provider that answers `dry_run` while active is shown as not enforced. A month change lifts nothing: a cap in
force stays until it is lifted. The states are in
`plugins/gcp-spend-protection-node/README.md`.

**Lifting.** `POST /api/gcp-spend-protection/v1/projects/<gcp-project-id>/lift-cap` with `{}`, by someone with
`gcp.spend.project.configure` and configure access to the project, or with `gcp.spend.admin.manage`. **Where the
environment is `hard_admin_only`, or cannot be read, only `gcp.spend.admin.manage` lifts.** On the page, a project a
cap holds has a card at the top, and its row says so and leads there. Someone who may not lift is told who can. The
card follows the lift by itself and says how it ended; when no answer comes (a proxy time-out), it says "being
checked", not that the lift failed. It reads again every 15
seconds, after five minutes every 5 minutes, and not while the tab is hidden. FinOps gets **Release: restored by hand** once a lift does not end.
The provider receives the state it returned when it capped. **Until the provider answers `lifted`, the page
says `lift not confirmed`, not `capped`**, and the job asks again with the same `capId`, up to 5 times. Such a cap holds
back the next one: each run that would cap logs it, the page says it, and `finopsRecipients` are mailed once a month;
they are also mailed after the fifth failed lift, whatever the spend.
Check the project, then lift again or release. Once a lift is asked, no `enforce` is sent again
for that cap, even when the lift fails. A lift holds, for the month of the cap and the month it is made in, until the
cap amount is raised above what it was when a person last asked the lift: one raised or merged since, and not asked again,
applies once it is settled. A workload stop names, on the page and by mail, every VM and Cloud Run service it has not
restored, whatever the reason (start failed, refused, not readable), until it is restored or left. A cap the plugin really applied is lifted even if it has gone back to shadow mode since. Asking
again asks the provider again, and changes no hold when nothing is in force. A provider that stops the project after its deadline is recorded as capped again: lift
again. When the provider cannot be called any more, restore the project by hand, then send `{"release": true}`
(`gcp.spend.admin.manage`).

Every enforce, lift and release is in `spend_audit_log` (`cap.enforce`, `cap.lift`, `cap.release`) and
`spend_enforcement_log`; `notifications.finopsRecipients` are mailed when a cap changes state (not on a lift).

#### Google spend caps (`gcp-native-spend-cap`)

```yaml
enforcement:
  defaultProvider: gcp-native-spend-cap
  nativeSpendCap:
    # Cloud Billing service ids, only these four accept a spend cap: AEFD-7695-64FA Gemini API,
    # C7E2-9256-1C43 Gemini Enterprise Agent Platform, 152E-C115-5142 Cloud Run, 29E7-DA93-CA13 Cloud Run functions.
    services: [AEFD-7695-64FA, 152E-C115-5142]
    # Who may be capped: a project whose environment or id is listed. Both empty: nobody.
    environments: [dev, sandbox]
    projects: []
    # A project carrying this label (any value) is never capped.
    excludeLabel: spend-cap-exempt
```

**What it does.** A [spend cap budget](https://docs.cloud.google.com/billing/docs/how-to/budgets-spend-caps) covers one
project and one service, counts **gross** cost (discounts and credits not deducted) and is enforced by Google when that
service alone reaches its amount. No call pauses a service on demand, so the plugin creates the budgets **as soon as a
hard cap is saved** (next run of `enforce-caps`; with `gitops.writeHardCap`, once its change request is merged), one per listed service, each of the full `threshold × (1 + margin)`:
an upper bound per service, **not a cap of the project total**, which can reach the amount times the number of services,
plus everything else. Persistent resources (virtual machines, storage, minimum instances) keep accruing. Google's
alert e-mails (50, 80, 100 %) go to billing administrators and project owners and cannot be changed. First-party
billing accounts only, no reseller account.

An amount is rounded up to the smallest unit of the currency (whole yen), and is at least 1: a cap is never armed
below what was asked. A refused creation is asked again once a day, or when the policy is saved, with one audit row for
the episode. A creation whose
answer was lost is looked for during two more runs before it is made again; a budget that shows up later is disarmed,
so one stays armed per service. With the billing export on, the drawer warns before a save when a service's gross cost
of the month is already at the amount: Google would pause it at once.

It does not need the billing export. The page says the hard cap is enforced only while every listed service has its
budget, read back within `maxExportAgeHours`; a paused service shows as `capped: <service> paused` after the next run
(or at a lift). `maxCapsPerRun` bounds the projects armed or changed in one run.

- **Lift** (`lift-cap`): each paused cap is set to `AWAITING_NEXT_PERIOD`; services can take up to one hour to resume.
  It is confirmed only once Google says so. Caps not reached **stay armed**. Google ends every pause at the next month.
- A lift frees every budget of the plugin that pauses a service, and says `lifted` only when none does.
- **A lift holds** for the billing month it is made in, made on the page or in the Google console, for a service that was
  paused: it is not armed again at or below the amount that was in force at Google (raised by hand included), or the
  policy's if higher, whatever happens in between (soft cap, shadow mode, allow-list, label, environment, other
  provider, restart). A higher amount arms it again; the next month too. A lift with nothing paused switches nothing off.
- After a lift, the page names the caps still armed (services not reached).
- **Changed by hand** (amount, scope, removed, converted), while the policy asks for the cap: kept as it is, the page
  shows both amounts, and `POST …/projects/<gcp-project-id>/restore-cap-amount` (the button in the drawer) writes the
  plugin's back. A save that changes the amount writes the new one too. Who may restore is who may lift.
- **No longer wanted** (soft cap, another provider, shadow mode, environment or allow-list that no longer permits it,
  exclusion label), changed by hand or not: the budget is turned into an alerts-only budget, at the next run. Until
  that is proven, the page says `a cap is still armed at Google`, and FinOps is mailed once (`cap.native.still_armed`).
  A project that left the inventory is disarmed too (an inventory that lists nothing counts as not read).
  Nothing is deleted; remove the leftovers yourself. A paused service stays paused until it is lifted. When the inventory, the Budgets API or the
  `enforcement` section cannot be read, nothing is armed, changed or disarmed.
- **Shadow mode** creates nothing (it records `cap.native.arm` as skipped) and still turns existing caps into
  alerts-only budgets. **Before uninstalling the plugin or removing its configuration**, follow
  [Removing every cap](#removing-every-cap): Google keeps enforcing the budgets that exist.
- These budgets are written by API, directly at Google, in both `mutationModes`, `gitops` included: they are not in
  your budgets repository, and a lift needs no merge. They are named
  `spend-cap <installation> <service> <project>`; do not adopt them in `budgets.adopt`.
- With gcp-core's simulated clients, a simulated Budgets API is used and nothing reaches Google.

**Stop and ask** before listing a project or an environment. No call of this provider was made against a real billing
account when it was written: try it on a sandbox project first.

#### Stopping workloads (`reversible-workload-stop`)

```yaml
enforcement:
  defaultProvider: reversible-workload-stop
  reversibleWorkloadStop:
    computeEngine: true
    cloudRunRegions: [europe-west1] # Cloud Run is listed region by region; empty: left alone
    # Who may be stopped: a project whose environment or id is listed. Both empty: nobody.
    environments: [dev, sandbox]
    projects: []
    excludeLabel: spend-cap-exempt # on a project, a VM or a service: never stopped
    maxResources: 100 # per attempt; more makes the cap partial, and it is retried
```

At the crossing (billing export, as for `webhook`), for a project listed now:

- **Compute Engine**: a running VM is stopped (`instances.stop`) only when it is of a kind that can be stopped and
  started again; disks and reserved addresses stay, and are still billed. Anything else, or unknown, **stays up and is
  named**:

  | Left up                                                                                                                                        | Why                                                                                                                                                                                                                                                                       |
  | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
  | Temporary (ephemeral) public IPv4 address, external IPv6                                                                                       | [released on stop](https://docs.cloud.google.com/compute/docs/instances/instance-lifecycle); **most VMs with a public address**                                                                                                                                           |
  | TPU, bare metal or unknown machine series                                                                                                      | "You can't restart TPU compute instances" ([limitations](https://docs.cloud.google.com/compute/docs/instances/stop-start-instance#limitations)); only the series of the [machine families guide](https://docs.cloud.google.com/compute/docs/machine-resource) are stopped |
  | Managed instance group, GKE nodes included                                                                                                     | [the group may recreate or revert it](https://docs.cloud.google.com/compute/docs/instance-groups/working-with-managed-instances)                                                                                                                                          |
  | Local SSD, or a disk of unknown type                                                                                                           | [data lost on stop](https://docs.cloud.google.com/compute/docs/disks/local-ssd)                                                                                                                                                                                           |
  | Customer-supplied disk key                                                                                                                     | the start needs the key                                                                                                                                                                                                                                                   |
  | Spot, preemptible, other non-standard provisioning                                                                                             | [no guaranteed capacity](https://docs.cloud.google.com/compute/docs/instances/create-use-spot)                                                                                                                                                                            |
  | Run time limit                                                                                                                                 | [Google stops or deletes it](https://docs.cloud.google.com/compute/docs/instances/limit-vm-runtime)                                                                                                                                                                       |
  | Resource policy, [instance schedules](https://docs.cloud.google.com/compute/docs/instances/schedule-instance-start-stop) among them (proposed) | a schedule would act behind the cap                                                                                                                                                                                                                                       |
  | [Dataproc node](https://docs.cloud.google.com/dataproc/docs/guides/creating-managing-labels) (proposed)                                        | part of a cluster                                                                                                                                                                                                                                                         |
  | Being repaired, or carrying the exclusion label                                                                                                |                                                                                                                                                                                                                                                                           |

  The drawer says, before a hard cap is saved, how many of this project's VMs would stay up and why.

- **Cloud Run**: each service is set to manual scaling with 0 instances
  ([manual scaling](https://docs.cloud.google.com/run/docs/configuring/services/manual-scaling)), with an annotation
  `gcp-spend-protection/cap` that marks it; requests fail until the lift. Only the scaling mode and the instance count
  are written, never the minimum or maximum. Jobs and worker pools are not touched.
- **Quotas** are not overridden: a quota preference cannot be deleted, so it could not be undone.
- The cap is `capped` only once every planned resource is read back stopped and every list was complete. A stop that is
  partial, refused, still shutting down (a graceful shutdown can last hours) or listed partially is `cap not confirmed`,
  retried, and liftable. **A cap that stopped nothing is not a cap** (proposed): the page says not enforced, with why.
- A cap stops what runs at that moment. What is created or started afterwards keeps running, a deployment pipeline
  included.
- **Proof within minutes.** Whose stop it was is read from the stop's operation (`clientOperationId`), and Compute Engine
  [keeps a completed operation for as little as 1 hour](https://docs.cloud.google.com/compute/docs/instances/viewing-compute-operations)
  (at most 14 days). The `follow-lifts` job, every minute, saves the proof while the operation is there. A backend that
  was down for more than an hour after a stop may have missed it.
- **Lift**: starts the VMs and restores the scaling of what this cap stopped, and nothing else. `lifted` is said once
  each resource is read back running, or is left as it is and named with the reason: started by somebody since (and
  perhaps stopped again), rescaled, recreated or deleted. While something is under way (a shutdown, a start not yet
  visible, many VMs), the lift answers `202`, the page says `lift not confirmed`, and the job goes on every minute.
- **A VM that stays off is never `lifted`** (proposed): when nothing proves that the cap stopped it (proof missed, stop
  refused or failed and the VM off all the same), it is not started. The page and a mail to FinOps name it and say what
  to do: start it in Compute Engine if it should run (the next pass, within 5 minutes, ends the lift), or FinOps
  releases the cap (`{"release": true}`).
- **A start that fails** (no capacity, quota, a permission missing): tried again after 5 minutes, then twice as long
  each time, at most every 6 hours; the others are started meanwhile. The mail and the page name each VM and the reason.
  **After 7 days** the plugin stops asking and says so in a mail and on the page. The lift stays not confirmed, and **no
  new cap is applied to the project**, Google spend caps included, until it is settled: somebody starts the VM (seen
  within 5 minutes), or FinOps releases the cap (`POST /api/gcp-spend-protection/v1/projects/<gcp-project-id>/lift-cap`
  with `{"release": true}`).
- A VM that got the exclusion label since the cap is not started, and is named as left as it is (proposed).
- **Every end names what was left as it is**, on the page and by mail, however many times the lift was asked, until a
  later lift reads it running. A release asks Google nothing: it names what was off when last read.
- **Mails**: the end of a lift (what runs again, what was left and why), and what a person has to do, once per VM and
  state. Another refused call (a list or a read) is tried five times, then FinOps is mailed with the error: the plugin
  does not ask again by itself. A cap first under way is mailed once it is applied or goes wrong.
- While a lift is not confirmed, no new cap is applied to the project.
- The state before is in `spend_workload_stops`: keep it in the database backups.

#### Going back to an earlier version

**Lift every cap first**, or release it, and wait until no project says `lift not confirmed`: the earlier version does not know these
caps. The `down` migration of this version drops `spend_workload_stops`, that is the saved state of what was stopped:
after it, what was not restored has to be restored by hand. Google spend caps stay armed at Google whatever version runs:
follow [Removing every cap](#removing-every-cap) first.

#### Removing every cap

Before the plugin goes away, or an older version comes back. With `gitops.writeHardCap` on, a soft save only takes
effect once merged, so do not stop at the save.

1. On each project with a hard cap, **lift** what is applied, or have FinOps **release** it where a machine cannot be
   started again, and wait until no project says `lift not confirmed`.
2. Save each of those projects as a soft cap.
3. With `writeHardCap` on: merge each change request, and wait until no project says `waits for merge`, `not applied`
   or `file differs`. Or set `writeHardCap: false` and restart: what **waits** then applies at once; save again any
   project that says `not applied` (a refused save does not apply by itself).
4. Let a run of `enforce-caps` pass (`enforcement.scheduleCron`, every two hours by default), with `mode: active` or
   `shadow`: both disarm.
5. **Check at Google** (Cloud Billing › Budgets & alerts, or `gcloud billing budgets list`): no budget whose name starts
   with `spend-cap ` of this installation still has a spend cap configured, and no project says
   `a cap is still armed at Google`. Delete the leftover alerts-only budgets yourself if you do not want them.

**Stop and ask** before listing a project or an environment, and never list production by default. No call of this
provider was made against a real project when it was written: try it on a sandbox first.

#### Webhook contract

```yaml
gcpSpendProtection:
  enforcement:
    defaultProvider: webhook
    webhook:
      url: https://soar.example.com/hooks/spend-cap
      allowedHosts: [soar.example.com]
      signingSecret: ${SPEND_WEBHOOK_SIGNING_SECRET} # at least 32 characters
      bearerToken: ${SPEND_WEBHOOK_TOKEN} # optional
      timeoutSeconds: 10 # 1 to 60
```

- `https` only, to a host of `allowedHosts`, **at a public address**: a name that resolves to a private, loopback,
  link-local or other special-purpose address is refused. No redirect is followed and no HTTP proxy is used.
- `POST` with a JSON body. Enforce: `{"version":1,"action":"enforce","capId","projectId","periodKey",
"monthlyThreshold","hardCapMarginPct","capAmount","currentSpend","currency","triggerReason"}`. Lift:
  `{"version":1,"action":"lift","capId","projectId","actor","state"}`, where `actor` is the e-mail of who lifts.
- Headers: `Idempotency-Key: <capId>:<action>`, `x-spend-timestamp` (ISO 8601) and
  `x-spend-signature: sha256=<hex HMAC-SHA-256 of "<timestamp>.<body>" with signingSecret>`. **Verify the signature
  and refuse an old timestamp.** Ignore an `enforce` that arrives for a `capId` already lifted.
- Answer `200`, `201` or `204` once it is done, within the timeout. The body is optional:
  `{"actions":["..."],"state":<any JSON, at most 16 KiB>}`; `state` comes back with the lift. The whole answer is at
  most 64 KiB. `202` is read as not done. `400`, `401`, `403`, `404`, `405`, `410`, `413`, `415` and `422` say that
  nothing was done; any other answer leaves the cap not confirmed.

#### Your own provider

A backend module adds it to the extension point of `-node`. Its id starts with `custom-`, it must be reversible, and
`liftCap` must be safe to repeat.

```ts
import { createBackendModule } from '@backstage/backend-plugin-api';
import { gcpSpendEnforcementExtensionPoint } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-node';

export default createBackendModule({
  pluginId: 'gcp-spend-protection',
  moduleId: 'my-enforcement',
  register(env) {
    env.registerInit({
      deps: { enforcement: gcpSpendEnforcementExtensionPoint },
      async init({ enforcement }) {
        enforcement.addProvider(myProvider); // a GcpSpendEnforcementProvider
      },
    });
  },
});
```

### The hard cap in the budget file (gitops mode)

With `gitops.writeHardCap: true` (see below), the file of a project with a hard cap carries, next to the budget:

```json
"capMode": "HARD",
"hardCapMarginPct": 20,
"capEnforcement": { "provider": "webhook", "appliesTo": "project", "note": "Not enforced by this file: …" }
```

- In shadow mode nothing is written: the preview, and the audit row, say the cap as the live change request would.
- **The file enforces nothing.** `budgets.tf` creates an alerts-only budget from it and ignores these fields; never
  build a cap from them. The plugin alone enforces: through `webhook` for an external system, or a Google mode.
- `capEnforcement.provider` is who would act **as configured when the file was written** (never updated by itself; Git dates the file): `none` with simulated clients, with
  `dry-run`, a provider not available or misconfigured, no billing export (except Google spend caps), a project the
  allow-list, a label or its environment keeps out. `appliesTo: each-service` for Google spend caps: the project total
  is not capped. Whether a cap is enforced now is on the plugin's page only.
- The plugin opens a change request and never merges it. Do not auto-merge a change of these fields.
- **With `writeHardCap` on, a hard cap waits for the merge** (table below): the plugin alone writes the file, and reads
  it back once the request is merged.

#### When a saved cap takes effect

In `gitops` mode with `writeHardCap: true`. "Cap" is the whole setting: hard or soft, budget amount and margin.

| What happens                                                                      | The cap in force                                                                                           | The page, the API, the audit and the mails                                                                                                                   |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A hard cap is saved: new, raised, lowered, another margin, or turned soft         | the previous one                                                                                           | waits for the merge of the change request, with its link                                                                                                     |
| The request is merged (gcp-core's `getChangeRequestState`; the file is then read) | the saved one                                                                                              | now in force: audit row and mail                                                                                                                             |
| The file already holds what was saved                                             | the saved one, at once                                                                                     | now in force                                                                                                                                                 |
| The request is closed without a merge                                             | the previous one                                                                                           | not applied; a mail to FinOps. It is read again at each run: reopened, it waits again; merged after all, it applies, unless a newer cap was merged meanwhile |
| A newer save is **soft, or the cap in force**, while a request is open            | the previous one                                                                                           | the open request is shown with "merging it applies nothing"; its merge is told and applies nothing (proposed)                                                |
| Another newer save while a request is open                                        | once that request is merged, its cap, until the newer one is merged                                        | the open request is shown with what its merge applies                                                                                                        |
| The merged file holds other values than saved (edited in the request or later)    | the previous one; never a value nobody saved                                                               | the file differs; a mail to FinOps. Save again, or set the file back to the saved values: seen at the next run                                               |
| The Git host is down, a restart, several replicas                                 | unchanged until the merge is read, once                                                                    | waits                                                                                                                                                        |
| A lift                                                                            | lifted at once, no merge, and it holds                                                                     | lifted                                                                                                                                                       |
| Shadow mode                                                                       | nothing is enforced or proposed; dry runs tell the saved cap                                               | shadow; live, the caps saved meanwhile wait for a merge                                                                                                      |
| `writeHardCap` off, or `api` mode                                                 | the saved one, at once                                                                                     | a hard cap applies as soon as it is saved                                                                                                                    |
| The switch is turned on                                                           | caps saved before stay in force                                                                            | unchanged                                                                                                                                                    |
| The switch is turned off, or `api` mode (at the next start)                       | a cap that **waited applies**; a cap **refused in Git does not**: the one before stays until the next save | each is logged and audited                                                                                                                                   |
| The project leaves the inventory                                                  | nothing new is capped                                                                                      | as for any project                                                                                                                                           |

**To stop a cap at once**, lift it (no merge): **Lift the cap**, on the project's card at the top of `/gcp-spend`, which
asks why; or the API. Who may: an owner with configure access to the project, or FinOps; only FinOps
where the environment keeps hard caps to FinOps (`POST /api/gcp-spend-protection/v1/projects/<gcp-project-id>/lift-cap`).

Every mode follows: a Google spend cap is armed, changed or removed only after the merge (written directly at Google by
API, not through Git); the workload stop, the webhook and `dry-run` act on the cap in force. Pacing, alerts and the
Cloud Billing budget file follow the saved amount. A later change of the file is looked for once a day.

**To go back** to a version without `20261231000000_cap_gate.js`: **that version applies every saved cap at once, the
ones refused in Git included.** Merge, or save back what waits or was refused, stop every instance, then undo the
migration as for the others (`npx knex migrate:down 20261231000000_cap_gate.js …`).

**To go back** to a version without `20270101000000_request_decisions.js`: that version ends no approval. Note the
approvals that have a last day still to come, to undo them by hand, then run
`npx knex migrate:down 20270101000000_request_decisions.js …` first (newest first).

- A project turned back to a soft budget gets a change request that removes the three fields. A soft budget's file is
  what it was before.
- A project that no longer exists keeps its file until you delete it; the plugin's caps follow the policy and the
  inventory, never the file.
- A provider or mode change opens no change request by itself: files are updated at each project's next save.

**Turning it on** (`gcpSpendProtection.gitops.writeHardCap`, off by default). Off, every file is what it was before
these fields existed, and a backend log line at start says how many hard caps the files do not carry. In this order:

1. copy the new `schemas/budget-file.schema.json` into the budgets repository (the old copy refuses a file with these
   fields, which would block that project's change request);
2. set `writeHardCap: true`.

Neither turning it on nor off opens a change request by itself. A project's file changes at its next save, or when a
sync that had not succeeded runs again: with the fields when on, without them when off. `schemaVersion` stays 1, and
your Terraform module of today keeps working. Changelog: "`gitops.writeHardCap` adds `capMode`, `hardCapMarginPct` and
`capEnforcement` to the budget files of hard-cap projects".

## Phase 5. CI jobs (GitOps mode only)

**Inputs**: the budgets repository (`gcpSpendProtection.gitops.repository`), its CI platform, the IaC pipeline that
applies budgets. **Do**:

1. Copy `schemas/budget-file.schema.json` of the plugin release you run into the budget files' directory (default
   `gcp-spend-budgets/`), and update it with the plugin.
2. Add the validation job: `templates/ci/github/validate-budget-files.yml` (to `.github/workflows/`) or
   `templates/ci/gitlab/validate-budget-files.gitlab-ci.yml` (`include:` it). It needs no cloud access and no
   secret; keep the pinned SHA (pin the GitLab image by digest in your copy).
3. Apply the merged files with your IaC: `templates/terraform/budgets.tf` builds one `google_billing_budget` per file,
   the same budget as `mutationMode: api`. Its identity needs `roles/billing.costsManager` on the billing account,
   `pubsub.topics.setIamPolicy` on the notification topic and `resourcemanager.projects.get` on each project whose
   file has no `projectNumber` (`docs/iam-permissions.md`), through workload identity federation bound to one
   protected branch, never a key. Keep the file's `displayName`
   (`gcp-spend-protection <project-id>`) as the budget's display name: the plugin never sees the id of a budget your
   pipeline creates, so it ties the budget's first Pub/Sub notification to the project by that name and records its
   id, only when the notification's billing account is the project's: `gcpSpendProtection.billingAccountId`, or else
   the billing account gcp-core reports for the project. With neither, nothing is tied (the notifications are
   stored without an alert): set `billingAccountId` in gitops mode. With `pubsub.verifyBudget: true` (the default)
   the plugin also reads the budget back first (`billing.budgets.list` on the billing account, docs/iam-permissions.md):
   it is tied only when the Budgets API lists, among the project's budgets of that display name, one with that id
   tracking exactly the project; otherwise, or when the read fails, nothing is tied and a backend warning names the id,
   with the code `BUDGET_READ_FAILED` and the error class when the read failed (often a missing `billing.budgets.list`),
   or `BUDGET_NOT_VERIFIED` and the reason (`not_listed`, `other_id`, `not_owned`) when the Budgets API refused it.
   The read is bounded: one listing (one `budgets.list` walk, possibly several pages) per backend instance and project
   every 5 minutes, whatever the budget ids notified, and the gcp-core project lookup likewise; the listing (or the
   read failure) answers every notification of the project in that window on that instance, so a budget created after
   it is tied on a notification after the window. A notification that is not tied is still acknowledged and stored
   without an alert; Cloud Billing sends a budget's notifications several times a day, and the next one is tied once
   the read succeeds. What a refused notification costs is bounded too (in both mutation modes): per backend
   instance, a refusal is stored in `spend_budget_events` and logged at most once per 5 minutes for each reason (one of
   `not_managed`, `not_a_project_budget`, `unknown_project`, `account`, `read_failed`, `not_listed`, `other_id`,
   `not_owned`, `replaced`, `recorded_meanwhile`), configured project (every other project name is one key) and budget
   id (the first 20 ids per reason and project have a slot each, the others share one), so the rows a publisher can
   cause are at most, per instance and window, (number of reasons reachable x 21) per configured project plus the
   same for the shared key (21 = 20 budget ids with a slot of their own plus one shared slot), whatever the ids it
   invents; a refusal is logged only once its row is stored, and a reason that has its own warning writes two lines
   for each row (the warning and the "stored, no alert" line), so the log lines are at most twice that bound, and a message whose fields the table could not hold
   (budget id over 128 characters or with a character other than letters, digits, `_` and `-`, message id over 256,
   amounts of 1e14 or more, a threshold fraction beyond 1e6, or any string with a character PostgreSQL cannot store)
   is a 400 without a row, whatever the string. Pub/Sub treats a 400 as a negative acknowledgment and resends the
   message until the subscription's retention ends ([push acknowledgement](https://docs.cloud.google.com/pubsub/docs/push)):
   keep the dead-letter policy of `templates/terraform/pubsub.tf` on the subscription
   ([dead-letter topics](https://docs.cloud.google.com/pubsub/docs/handling-failures)), so that a message the plugin can
   never store is forwarded after `max_delivery_attempts` (10 there) instead of being resent for days; watch the
   dead-letter subscription (it also receives the messages that failed during an outage of the plugin's database, to
   be republished once it is back). Acknowledging an invalid message with a 2xx was not chosen: it would hide a broken
   publisher and drop the message for good. Repeats left out are
   acknowledged (204) and counted: the next row stored for that key carries the number left out in its
   `suppressed_before` column (the count of a slot that had to give way to another budget id is reported on the next row
   recorded through the shared slot, which may be of another budget id), and the backend log line says "N similar refused notifications left out since the last
   one stored". A count waits for the next refusal of its key to be reported, and is lost if the instance restarts
   first. Notifications of a budget tied to a project are never left out. `false` skips the read and trusts every publisher on the topic. With gcp-core's simulated clients the Budgets API
   is simulated and empty, so `true` ties no budget: try notifications there with `false`, never in production.
   **Never keep two budgets with the same display
   name**: when you move a project from `mutationMode: api` to `gitops`, import the budget the plugin created into
   your IaC or delete it. The newest id replaces the recorded one (whether the plugin or a notification recorded it),
   and an id once replaced is not tied again while the budget that replaced it stands (it is named in a backend
   warning). With `pubsub.verifyBudget: true`, it is tied back on its next notification once the Budgets API no longer
   lists the budget that replaced it (you deleted the duplicate). With `false` the plugin cannot see that: after
   deleting the duplicate, clear the project's record (operator reset, on the plugin's database:
   `UPDATE spend_project_policies SET budget_resource_name = NULL, budget_id = NULL WHERE project_id = '<project-id>'`)
   and the next notification of the remaining budget is tied. Without the read-back, a notification of the deleted
   duplicate that Pub/Sub delivers late (a retry) is tied as well if it arrives first: wait for the subscription to
   drain (no unacknowledged message) before the reset, or repeat the reset if the warning comes back. When you upgrade
   a project that moved from `api` to `gitops` before this release, delete or import the budget the plugin created
   before you upgrade: an id replaced before the upgrade that never sent a notification is not known as replaced, and
   its next notification would take the record back.
4. Configure gcp-core's GitOps provider with a token scoped to that repository (push branches, open merge requests,
   never merge). **Outputs**: a test merge request validated by CI. **Stop and ask** before giving the provider any
   right beyond that repository.

**What shadow mode tests in `gitops` mode.** With `gcpCore.shadowMode: true`, each save is tried with gcp-core's
preview of the change request, which only reads: the token, the repository, the target branch and the budget file. The
project's sync state says `SHADOW` with what was read, or `FAILED` with the reason of the refusal (`unauthorised`,
`forbidden`, `not_found`, `symlink`…), retried like any failed sync; the `budget.sync` audit row carries it. A read
does not test **the write rights of the token, nor the rules of the repository** (protected branches, push rules,
rulesets): the first live write does. The token needs the read access of the preview
([gcp-core, GitOps](https://github.com/gcp-backstage-plugins/backstage-gcp-core/blob/a09edd3227109f207fcc7e72d24ff2f1cf2a8817/HOW_TO_INTEGRATE.md)):
GitLab `read_api`, GitHub Contents read. With `gcpSpendProtection.mode: shadow` and `gcpCore.shadowMode: false`, nothing
is sent to the provider, not even a read, and nothing is tested; the start log says so. With no
`gcpCore.gitops.provider` (gcp-core's simulator), the state says "the Git provider is simulated, nothing was tested". A
provider of your own without `previewChangeRequest` is said "not checked".

**One gcp-core for all the suite's plugins**, at commit `a09edd3227109f207fcc7e72d24ff2f1cf2a8817` or later: the preview
starts there. Upgrade the gcp-core lines of your `resolutions` together, for every plugin you install.

One change request per project is open at a time: a save made while it is open waits and is proposed once it is
merged or closed (ADR 0006, proposed, #38); the page shows the state and the link. Each attempt opens its own branch
(`gcp-spend/<project-id>-<epoch ms>`). The commit message is the title, then a `Gcp-Core-Request: <random id>` line
that gcp-core adds (a pipeline rule on commit messages has to accept it). The project id is written byte for byte in
the title, commit message and description (`my-project-123456` included), so it can be copied and searched, unless a forge would read part of it
as a reference: a `gh-<digits>` or `gl-<digits>` word, or a prefix you list in gcp-core's
`gcpCore.referencePrefixes` (`*`: every digit run after a hyphen), gets a zero-width space before its digits. The requester e-mail of the "Requested by" line follows the same rule.
A change request of the latest save **closed without merge** ends in `REFUSED`:
the run reports the project failed, nothing is reopened (even when a Git host error interrupted the polling), and
the next save of the project proposes again. A change
request opened by a run that could not record it is named in the backend log (it stays open; close it by hand) and
the next attempt, after the retry delay (5 minutes, doubling up to 6 hours: each attempt is counted before it
writes), opens a new one.

**The file belongs to the plugin**: saving a budget proposes the whole file again, so it proposes to overwrite edits
made by hand in it. They show as reverted in the diff of the change request: read it before you merge, and keep your own
settings in your IaC, not in the file.

**A branch left behind**: when a write fails and gcp-core cannot tell that no branch it created remains, the project's
state (`FAILED`), the backend log and the audit row say that one may have been left, in which repository, under the
prefix `gcp-spend/` for that project, and why the write failed. Look at the branches `gcp-spend/<project-id>-…` and at
their change requests, if any, and delete what is left. The write is retried
on a new branch in the meantime.

## Phase 6. Verify, in shadow mode

- `GET /api/gcp-spend-protection/v1/health` answers `{"status":"ok"}`.
- `GET /api/gcp-spend-protection/v1/projects`, signed in, lists only the projects gcp-core grants you; another
  project id in `GET /v1/projects/:projectId` answers 404; without `gcp.spend.project.read` the answer is 403.
- `PUT /api/gcp-spend-protection/v1/projects/<gcp-project-id>/policy` with a threshold inside the environment's
  `minSelfServiceThreshold`..`maxSelfServiceThreshold` answers 200 and appears in `spend_audit_log`; above the
  ceiling with a `justification` it answers 202 (exception request, policy unchanged; the same requester's next save
  updates it, another requester's answers 409 `REQUEST_PENDING`, ADR 0007); a refused change answers 422
  with the guardrail code in `error.details.reason`; the 200 answer carries `budgetSync: "PENDING"`.
- The `budget-sync` job runs on `budgetSync.scheduleCron` (default every 10 minutes, one instance at a time). In shadow
  mode it writes nothing and audits `budget.sync` as `shadow_skip` (state `SHADOW`). In `mode: active` with
  `mutationMode: api` it creates or updates one budget per project (state `SYNCED`; a failure is retried with a
  growing delay, 5 minutes up to 6 hours). Which budget it may write, and what of it, is in phase 2 › "Budgets that
  already exist";
  with `mutationMode: gitops` it opens one change request (state `AWAITING_MERGE`, then `SYNCED` once merged,
  `REFUSED` once closed without merge; a GitOps provider error is `FAILED`, retried with the same delays, and named
  in the job run). A change request is audited twice, in two logs: `budget.sync` in `spend_audit_log` (the plugin's
  decision) and `gcpcore.gitops.change_request.open` in gcp-core's audit log when you pass `overrides.audit` (the
  provider's write); give gcp-core its own table, not `spend_audit_log`. The backend refuses to start in
  `mode: active` with gcp-core shadow mode off while gcp-core's clients or GitOps provider are simulated (the error
  names the key).
- `GET /api/gcp-spend-protection/v1/settings` answers the mode, mutation mode, currency, environment guardrails and
  `canManage` (the caller holds `gcp.spend.admin.manage`; additive field);
  `GET /v1/requests` lists only the caller's own exception requests.
- **FinOps decides exception requests** on `/gcp-spend`, under "Requests to decide" (`gcp.spend.admin.manage`), or
  through `GET /v1/admin/exceptions` and `POST /v1/admin/exceptions/:id/approve` (`version` as listed; optional
  `monthlyThreshold`, `expiresOn` as `YYYY-MM-DD`, `overChange`) or `/reject` (`version`, `reason`). Nobody decides
  their own request (403 `OWN_REQUEST`). A request already decided answers 409 `ALREADY_DECIDED`, one its requester
  changed meanwhile 409 `REQUEST_CHANGED`, a policy saved after the request 409 `POLICY_CHANGED` unless `overChange`
  is true, and a change the environment does not allow 422 `POLICY_REJECTED`. An approval is a save like any other:
  audited (`threshold_request.approve`), written to the budget, and a hard cap still waits for its merge where
  `writeHardCap` is on. The requester is mailed the decision through gcp-core notifications (topic `spend.request`),
  retried by `spend-notify`.
- **An approval with a last day** ends the day after it (US Pacific), at the next `spend-notify` run: the policy that
  was there before is saved again (a project that had none gets its environment's `maxSelfServiceThreshold`, soft),
  audited `threshold_request.expire`, and the requester is told. If a person saved the policy after the approval, it is
  left as it is, and the requester is told that too. A lower threshold can put the project over its hard cap: the next
  `enforce-caps` run then applies it.
- **Exceptions that follow one another** before the first ends: the last one given applies; when the last that runs
  ends, what applied before the first comes back. An approval without a last day replaces them all.
- **A hard cap that comes back** with the end of an exception is told in the approval mail, to the requester and
  `notifications.finopsRecipients`, with the day, the spend so far and the amount at which the project stops, and again
  `exceptions.capReturnReminderDays` days before (default 3; not twice when the approval is that close to the end).
  `exceptions.maxDays` (default 366) is the furthest last day that can be given. While the plugin runs in shadow mode,
  the mails and the dialog say that nothing is written outside Backstage and no cap acts.
- When the project inventory cannot be read, the queue still opens and a request can be rejected; an approval answers
  503 `UPSTREAM_UNAVAILABLE`.
- An exception request (202 above) is sent once to `notifications.finopsRecipients` by the `spend-notify` job (every
  5 minutes; retried on a provider failure), with an ITSM event when `notifications.itsm` is true. While gcp-core
  only logs (`gcpCore.notifications.mode: log`, its default) or runs in shadow, or when neither recipients nor ITSM
  are configured, nothing is delivered: the job counts the request `skipped` and keeps it pending (retried with the
  same growing delay, at most every 6 hours), so it is sent once a real channel is live. gcp-core tells why it skipped
  (`NotificationResult.reason`, `NotificationSkipReason`): `shadow` and `log-only` end when you go live, so they are
  retried; `no-recipient` (live, but no address passed gcp-core's e-mail check and no catalog user could be reached) is
  final for that version of the request: the mail is not retried, the request leaves the queue (its row keeps
  `mail_skipped_reason`), the run counts it `skipped` once, and the audit log gets one row, action
  `threshold_request.notify_skipped` with the reason. The ITSM event, if enabled, keeps its own retry. Fix the
  recipients, then ask the requester to update the request (an update clears the skip and the mail is tried again). A
  skip without a reason (an older gcp-core or a custom provider) is retried as before. A failed mail or ITSM event
  is logged with its error code; the mail waits for the ticket unless gcp-core refuses the event as invalid
  (`INVALID_REQUEST`). That refusal is final: the mail goes out without a ticket, the request records the state
  `notify_failed` with the reason (audit action `threshold_request.notify_failed`), the run reports it failed once,
  and the event is never sent again for that version of the request. A requester update clears the state and the
  event is tried again, but the values gcp-core refuses (the project id and the requester's e-mail address) cannot change
  through an update, so the event is refused and audited again. A refusal, or a final mail skip (`no-recipient`), that cannot be written with its audit
  row (a database error) fails only that request in the run: the transaction is rolled back, the other results (the mail
  sent) are kept unless the database is down for that write too, and the refusal or the skip is not recorded, so the next
  run refuses or skips again and audits it once (no mail goes out again for a skip). Any other failure is retried. The mail and the ITSM event (with or without a ticket key from the hook) are each sent once per
  version of the request, even when the other one is retried. When its requester changes a pending request, the mail
  and the ITSM event go out again with the new amount: once an event was recorded for an earlier version (with or
  without a ticket key from the hook), the new event has the action `threshold_request.update` and names the earlier
  ticket when there is one (`details.previousTicketKey`), and the request keeps the earlier ticket key until the new
  event brings one. The mail names only the ticket of its own version, never the earlier one. A request its requester
  changes while the job runs is not marked notified with the older amount: the new amount is sent on the next run,
  and an event already recorded for the older amount (and its ticket) is kept on the request.
- The page `/gcp-spend` lists your projects (spend, threshold or environment default, pacing, cap, 30-day sparkline,
  top 3 services, budget sync state) and shows the "Shadow mode" badge; **Configure**, under the project's name,
  opens the drawer (hard cap only where the environment allows it, with its impact warning and confirmation). The page
  says the sync states in words: `PENDING` "Pending", `SHADOW` "Simulated (shadow mode)", `SYNCED` "Up to date",
  `FAILED` "Failed", `AWAITING_MERGE` "Waiting for merge", `REFUSED` "Change refused".
- With `pubsub.enabled`, `POST /api/gcp-spend-protection/v1/pubsub/budget` without a Google OIDC token answers 401; a
  test budget message is accepted once and a redelivery (same `messageId`) is not counted twice. A notification of a
  budget the plugin does not know by id is tied to a project only in `mutationMode: gitops`, by its display name
  `gcp-spend-protection <project-id>` of a configured project and the project's billing account, once the Budgets
  API shows that budget as the project's (`pubsub.verifyBudget`, phase 5); a test message with an invented budget id
  is stored without an alert and ties nothing (a real notification of that project within the next 5 minutes is
  answered from the same listing, so it is tied only if its budget already existed when the test message arrived); in
  `mutationMode: api` only the `budget-sync` job records a budget, so a notification that arrives before the first
  sync is stored without an alert. Any other unknown budget is stored without an alert, at most once per window,
  reason, project and budget id (a flood of invented ones leaves a bounded number of rows and backend log lines; the
  `suppressed_before` column of the next row says how many were left out).
- With `billingExport.enabled`, the `spend-scan` job runs on `scanScheduleCron` (one instance at a time, PostgreSQL
  advisory lock) and records the export freshness; the job summary is logged. Each query is capped by
  `billingExport.maxBytesBilled`; a run that reaches the 100 000-row limit fails (see the job runs) rather than
  truncating.
- Whenever `gcpSpendProtection` is configured, the `alert-resolve` job runs every 30 minutes (one instance at a time)
  and resolves alerts of a past month or without a signal for `alerts.quietHoursToResolve` hours, with or without the
  billing export.

**Months and days are Google's.** A month starts and a day is cut at midnight US Pacific time, as in
[Cloud Billing reports](https://docs.cloud.google.com/billing/docs/how-to/reports): the page's month and month to date,
the daily figures, pacing, caps and the resolution of alerts of a past month. **Upgrading** from a version that counted
them in UTC: the next scan reads its window again (`growthDetection.baselineDays` + 1 days, and the month to date) and
replaces the cached days from the first one the export answers, so a figure may move from one day or month to the one
before; older days keep their UTC cut. An open alert stored under the next month (raised in the first hours of a UTC month) stays
open until it is quiet or that month ends. Both versions must not run side by side: the older one writes UTC days.

**To go back** to a version that counted in UTC: no migration to undo. Stop every backend instance and start the older
version. It overwrites the days it reads again but removes none, so a cost could stay on two neighbouring days; to
avoid that, delete what it will read again before starting it (its next scan writes it back), on the plugin's database:

```sql
DELETE FROM spend_cost_daily WHERE usage_date >= LEAST(date_trunc('month', now())::date, current_date - 29);
```

`29` is `growthDetection.baselineDays` + 1.

### Going live, and upgrading to gcp-core 0.2.0

Budget writes need both switches: `gcpSpendProtection.mode: active` and `gcpCore.shadowMode: false` (`true` by default,
even without a `gcpCore` block). Set them together: with either one in shadow, `budget-sync` writes nothing and audits
`shadow_skip`.

Upgrading: move the gcp-core lines of your `resolutions` to the commit pinned by this repository. The plugin calls no
gcp-core client write (Cloud Identity, Service Usage), so the 0.2.0 shadow boundary on those clients changes nothing
for it. gcp-core also refuses ambiguous user resolution: an e-mail carried by more than one catalog `User` entity gets
`UNAUTHENTICATED`.

## Phase 7. Report upstream

**Upstream first** (SUITE.md §7): every problem, missing hook or hard-coded value found during these phases is
reported upstream with the Fork change, bug or feature form of
[gcp-backstage-plugins/backstage-gcp-spend-protection](https://github.com/gcp-backstage-plugins/backstage-gcp-spend-protection/issues/new/choose)
**before** any local patch, public-safe (no company name, id or URL). A local patch without an upstream issue is a
defect of the integration.
