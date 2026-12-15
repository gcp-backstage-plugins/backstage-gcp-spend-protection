# Open-Source Backstage Plugin Specification: GCP FinOps & Spend Protection (`gcp-spend-protection`)

> **Document Type:** Functional & Technical Specification (Outsourcing / RFP Ready)  
> **Target Ecosystem:** Backstage (New Backend System + React Frontend)  
> **Shared Dependency:** `gcp-core` (for project scoping, ADC/WIF, optional ITSM/GitOps hooks)  
> **Target License:** Apache License 2.0 (Open Source)  
> **Version:** 1.0  
> **Date:** 2026-12-02  

---

## 1. Executive Summary & Objectives

### 1.1 Purpose
`gcp-spend-protection` is an open-source Backstage plugin enabling **self-service FinOps budget configuration, intelligent burn-rate / anomaly alerting, and reversible spend-cap protection** across Google Cloud projects.

It solves three recurring GCP cost-governance gaps:
1. **Slow monthly alerts:** Standard GCP Cloud Billing budgets alert only after a monthly threshold is crossed; a runaway AI/GPU workload or leaked credential can burn thousands in hours.
2. **Lack of self-service visibility & control:** Project owners lack a unified place to view spend trajectories and adjust monthly thresholds for the projects they own, within FinOps guardrails.
3. **Unsafe "hard cap" patterns:** Disabling a project's billing account (`disable-billing`) can **irretrievably destroy GCP resources**; organizations need safe, reversible enforcement mechanisms with explicit opt-in and configurable safety margins.

### 1.2 Three Functional Pillars
1. **User Self-Service UI (Project Owners / Authorized Users):** View spend, pacing ratio, and active alerts for projects where the user holds credentials (via `gcp-core`); configure monthly thresholds, pacing rules, and soft-cap vs. hard-cap mode (+ margin) within admin-defined guardrails.
2. **Admin / FinOps Operations UI:** Manage global policy standards per environment (`dev` / `staging` / `prod`), approve threshold exception requests above policy ceilings, acknowledge/resolve critical spend alerts, configure enforcement modes (dry-run / shadow vs. active), and review the full audit log.
3. **Admin BI / KPI / Reporting UI:** Estate-wide spend protection coverage, active critical/warning alerts, 30-day sparklines, top runaway services/SKUs, pacing compliance, cap-trigger history, and audited CSV exports.

---

## 2. Scope Boundary: Open-Source Core vs. Enterprise-Specific Extensions

| Capability | Placement | Rationale & Integration Mechanism |
| :--- | :---: | :--- |
| **User Self-Service UI** (project list scoped by user access, threshold editor, soft/hard cap selector, pacing status, 30d sparkline) | **OSS Core** | Universal FinOps self-service experience driven by `gcp-core` project scoping. |
| **Monthly Budgets & Pub/Sub Ingestion** (Cloud Billing Budgets API + OIDC-verified Pub/Sub push webhook with deduplication) | **OSS Core** | Standard GCP Cloud Billing pattern; eliminates alert flooding via deduplicated state machine. |
| **Pacing / Time-Ratio Alerting** (e.g., alert when monthly spend % exceeds elapsed-month time ratio by configurable factor, or weekly pacing > X%) | **OSS Core** | Configurable rule engine in `app-config.yaml` and per-project overrides. |
| **Fast Exponential Growth Detection** (BigQuery Billing Export reader + 28-day median/MAD baseline + 6h/24h doubling-time detector) | **OSS Core** | Catches runaway workloads within hours rather than waiting for monthly thresholds. |
| **Pluggable Soft Cap & Reversible Hard Cap Enforcement** (`GcpSpendEnforcementProvider`: native GCP Spend Caps, reversible VM/Cloud Run stop, quota override to 0, webhook) | **OSS Core** | Safe, reversible enforcement with explicit opt-in and `+n%` safety margin; **never** unlinks billing by default. |
| **Admin Policy Guardrails & Approval Workflow** (default thresholds & max self-service ceilings per environment, exception approval queue) | **OSS Core** | Prevents users from setting arbitrary unlimited budgets without FinOps sign-off. |
| **BI / KPI Dashboard & CSV Exports** | **OSS Core** | Embedded observability without requiring an external BI tool. |
| **Corporate IaC & Pub/Sub / Billing Export Provisioning** (Terraform for Pub/Sub topic, OIDC push subscription, BigQuery export permissions) | **Enterprise Internal** | Deployed in the adopting organization's Backstage / GCP Landing Zone IaC (reference Terraform snippets provided in OSS docs). |
| **Custom Corporate Enforcement Actions** (e.g., proprietary IAM lockdown, internal incident pager / SOC bridge) | **Enterprise Internal** | Implemented via `GcpSpendEnforcementProvider` or `GcpSpendNotificationProvider` extension points. |
| **Legacy Cost-Robot Migration Bridges** (e.g., importing legacy spreadsheet thresholds) | **Enterprise Internal** | Handled via generic JSON/CSV import API or temporary internal script. |

---

## 3. Architecture & Backstage Integration

```mermaid
flowchart LR
  subgraph Backstage["Backstage IDP"]
    FE["Frontend Plugin<br/>(My Projects · FinOps Admin · BI)"]
    BE["Backend Plugin<br/>(REST API · Alert Engine · Scheduler)"]
    CORE["gcp-core<br/>(Access Resolver · ITSM · GitOps)"]
    DB[("PostgreSQL<br/>(Knex Migrations)")]
  end

  subgraph GCP["Google Cloud Platform"]
    BUD["Cloud Billing<br/>Budgets API"]
    PS["Pub/Sub Push<br/>(OIDC Verified)"]
    BQ["BigQuery Standard<br/>Billing Export (RO)"]
    ENF["Reversible Enforcement<br/>(Native Spend Caps / Quotas / Stop)"]
  end

  FE --> BE
  BE --- CORE
  BE --- DB
  BE -->|Create/Update Budgets| BUD
  BUD --> PS -->|POST /pubsub/budget| BE
  BQ -->|Scheduled Scan| BE
  BE -.->|Opt-in Hard Cap + Margin| ENF
```

### 3.1 Permissions (`gcp-spend-protection-common`)
- `gcp.spend.project.read`: View spend & thresholds on projects where `gcp-core` grants `read` or higher.
- `gcp.spend.project.configure`: Edit monthly threshold, pacing settings, and cap mode on projects where `gcp-core` grants `configure` or higher (subject to environment policy ceilings).
- `gcp.spend.admin.manage`: Approve ceiling exceptions, acknowledge/resolve alerts, manage global defaults, trigger scans, view all projects, export CSV.
- `gcp.spend.superadmin.enforcement`: Enable/disable live enforcement mode (vs. dry-run/shadow) and manage global hard-cap safety policies.

---

## 4. Functional Specification

### 4.1 Pillar 1 — End-User Self-Service UI (`/gcp-spend`)
Users see **only the GCP projects they have access to** (resolved via `gcp-core`, filterable by environment, status, and alert level):
- **Project Spend Card / Table:**
  - Project ID, Display Name, Environment, Current Month Spend vs. Monthly Budget (`%` bar), **Pacing Indicator** (*On Track* / *Ahead of Pace* / *Warning* / *Critical*), Cap Mode badge (`Soft Cap` / `Hard Cap +N%` / `Shadow`), 30-day daily sparkline, Top 3 Services/SKUs.
- **Self-Service Configuration Drawer (for projects with `configure` access):**
  - **Monthly Threshold:** Numeric amount in configured currency.
    - If `<= environment.maxSelfServiceThreshold`: applied immediately (directly via Cloud Billing Budgets API or via GitOps MR depending on `mutationMode: api | gitops`).
    - If `> environment.maxSelfServiceThreshold`: creates an **Exception Request** (mandatory justification) routed to the FinOps Admin Approval Queue.
  - **Pacing Alert Settings:**
    - Enable/disable calendar time-ratio alerting, e.g.:
      - *Weekly pacing:* alert if spend exceeds `20%` (or configurable `X%`) per elapsed week, OR
      - *Dynamic time-ratio pacing:* alert when `spendRatio > elapsedMonthRatio * pacingMultiplier` (e.g., spend > `1.25×` elapsed time of the month, with a minimum spend floor such as `50` to avoid noise on day 1).
  - **Cap Mode Selection (`Soft Cap` vs. `Hard Cap`):**
    - **Soft Cap (Default):** Alert-only via deduplicated notifications (email / Slack / webhook) at configured thresholds (e.g., `50%`, `90%`, `100%`, `150%` actual + `100%` forecast).
    - **Hard Cap + Margin (`+ n%`, e.g., `+10%`, `+20%`):**
      - Only selectable on environments where Hard Cap is permitted by Admin policy (e.g., allowed on `dev`/`sandbox`, restricted or admin-only on `prod`).
      - Displays a clear impact warning stating which **reversible enforcement mechanism** will trigger once spend crosses `threshold * (1 + marginPct / 100)`:
        1. **GCP Native Spend Cap** (pauses supported services such as Vertex AI / Gemini API / Cloud Run / Cloud Functions cleanly without deleting data), AND/OR
        2. **Reversible Workload Stop / Quota Cap** (stops Compute VMs, scales Cloud Run to 0, sets GPU/AI quota overrides to 0).
      - Requires explicit checkbox confirmation and records actor, timestamp, and optional ITSM ticket.
      - Includes a **Lift Cap / Resume** self-service or admin action (audited) when a project is capped.

### 4.2 Pillar 2 — Admin / FinOps Operations UI
- **Critical Spend & Alerts Queue:**
  - Unified list of all active alerts across the estate from three signal sources:
    1. **Budget Crossings** (Pub/Sub push notifications, deduplicated per `project + kind + threshold + period`).
    2. **Pacing Violations** (monthly spend ratio ahead of elapsed time ratio).
    3. **Fast Exponential Growth** (hourly/daily BigQuery billing export vs. 28-day median/MAD baseline + doubling time).
  - **State Machine:** `OPEN` → `ACKNOWLEDGED` (mandatory note, audited; never reopened by repeat Pub/Sub ticks for the same threshold) → `RESOLVED` (new billing period or 48h without signal).
- **Threshold Exception Approvals:** Approve or reject user requests exceeding environment ceilings (mandatory reason on reject, audited).
- **Environment Policy Standards:** Configure default budget, min/max self-service ceiling, allowed cap modes (`soft_only` vs `soft_or_hard`), default hard-cap margin `%`, and pacing thresholds per environment (`dev`, `staging`, `prod`).
- **Global Enforcement Safety Switch:** Master toggle between **`shadow` (dry-run — logs what would be capped, never mutates)** and **`active`**, plus per-project circuit breaker.
- **Audit Log:** Append-only log of all threshold changes, cap mode toggles, alert acknowledgements, and enforcement executions (with ITSM ticket links if configured).

### 4.3 Pillar 3 — Admin BI / KPI / Reporting UI
- **KPI Summary Tiles:** Total monitored projects, Budget coverage `%`, Open Critical / Warning alerts, Projects currently Hard-Capped, Billing export freshness.
- **Analytics Views (14 / 30 / 90 days):**
  - Estate spend vs. aggregate budgets over time.
  - Alert volume by signal type (`budget`, `pacing`, `growth`) and environment.
  - Top N fastest-growing projects & top SKUs.
  - Enforcement trigger history & mean time to acknowledge (MTTA).
- **Audited CSV Export** on all tables (sanitized against formula injection).

---

## 5. Detection & Enforcement Algorithms

### 5.1 Pacing Alert Formula (Time-Ratio)
Evaluated periodically (e.g., every 2 hours on fresh billing export data):
```text
elapsedRatio = elapsedHoursInMonth / totalHoursInMonth
spendRatio   = monthToDateNetCost / monthlyThreshold
```
Triggers a `PACING` alert when:
- `monthToDateNetCost >= pacingMinCostFloor` (avoids false positives on day 1–2), AND
- Either **Proportional Pacing**: `spendRatio > elapsedRatio * pacingMultiplier` (e.g. `1.25`), OR **Weekly Step Pacing**: `spendRatio > (currentWeekOfMonth * maxWeeklySharePct)` (e.g. `20%` or `25%` per week).

### 5.2 Fast Exponential Growth Detection (Anti-Explosion)
Protects against stolen credentials, crypto mining, or runaway AI loops within hours:
- Computes per-project **28-day median** daily net cost and **MAD** (Median Absolute Deviation, floored at 5% of baseline) from BigQuery Billing Export (excluding the latest partial day).
- Computes `last24h` and `last6h` net costs from hourly export rows.
- `growthFactor = max(last24h, 4 * last6h) / max(median, baselineFloor)`
- `robustZ = (last24h - median) / (1.4826 * MAD)`
- `doublingTimeHours = 6 * ln(2) / ln(last6h / prev6h)` (when growing)
- Configurable severity levels (defaults: ignore below `50/24h`; `CRITICAL` if `last24h >= 150` AND (`growth >= 10 && z >= 3.5` OR `doublingTime <= 6h && growth >= 3`); `WARNING` if `growth >= 3 && z >= 3.5`; `INFO` if `growth >= 2`).
- Projects with `< 7` days of history are capped at `INFO` (*insufficient history*).

### 5.3 Pluggable Hard-Cap Enforcement (`GcpSpendEnforcementProvider`)
```ts
export interface SpendCapContext {
  projectId: string;
  monthlyThreshold: number;
  hardCapMarginPct: number;
  currentSpend: number;
  triggerReason: string;
  dryRun: boolean;
}

export interface GcpSpendEnforcementProvider {
  readonly id: string;
  readonly reversible: boolean;
  enforceCap(ctx: SpendCapContext): Promise<{ status: 'enforced' | 'dry_run' | 'failed'; actions: string[]; error?: string }>;
  liftCap(projectId: string, actorEmail: string): Promise<{ status: 'lifted' | 'failed'; actions: string[]; error?: string }>;
}
```
**Built-in OSS Enforcement Providers:**
1. `gcp-native-spend-cap`: Configures GCP Billing native Spend Caps on supported services (Vertex AI, Gemini API, Cloud Run, Cloud Functions).
2. `reversible-workload-stop`: Stops Compute Engine instances, sets Cloud Run `maxScale=0`, and/or applies configurable quota overrides (e.g. GPU/LLM = 0); persists pre-cap state in PostgreSQL so `liftCap()` restores cleanly.
3. `webhook`: Calls an external remediation endpoint (e.g., Cloud Function / SOAR).
4. `dry-run`: Logs and notifies only.

> **Explicit Safety Rule:** Billing account unlinking (`disable-billing`) MUST NOT be implemented as a built-in provider due to Google Cloud's documented risk of irreversible resource deletion.

---

## 6. Data Model, API & Configuration

### 6.1 Core PostgreSQL Tables (Knex Migrations)
- `spend_project_policies`: `project_id` PK, `monthly_threshold`, `currency`, `cap_mode` (`SOFT` | `HARD`), `hard_cap_margin_pct`, `enforcement_provider`, `pacing_enabled`, `pacing_config_json`, `budget_resource_name`, `is_capped`, `capped_at`, `updated_by`, `updated_at`.
- `spend_threshold_requests`: Exception requests above environment ceilings (`id`, `project_id`, `requester_email`, `requested_threshold`, `requested_cap_mode`, `justification`, `status`, `decided_by`, `decision_reason`).
- `spend_budget_events`: Deduplicated Pub/Sub budget messages (`message_id` PK, `project_id`, `cost_amount`, `budget_amount`, `threshold_pct`, `kind`, `received_at`, `suppressed_before`: refused notifications of the same kind left out since the previous row, #78).
- `spend_alerts`: Deduplicated active/historical alerts (`id`, `project_id`, `signal_type` [`BUDGET`/`PACING`/`GROWTH`], `severity`, `period_key`, `status` [`OPEN`/`ACKNOWLEDGED`/`RESOLVED`], `current_cost`, `details_json`, `acked_by`, `acked_note`, `occurrences`).
- `spend_cost_daily` & `spend_cost_hourly` & `spend_top_skus`: Cached BigQuery billing export slices (90-day / 72-hour retention).
- `spend_enforcement_log` & `spend_audit_log`: Append-only records of every cap/lift and policy mutation.

### 6.2 Core REST Endpoints (`/api/gcp-spend-protection`)
- `GET /projects` — List scoped projects with current spend, pacing, threshold, cap mode, and open alerts.
- `PUT /projects/:projectId/policy` — Update threshold / pacing / cap mode (applies directly or creates exception request if above ceiling).
- `POST /projects/:projectId/lift-cap` — Lift an active reversible hard cap (audited).
- `POST /pubsub/budget` — OIDC-verified Pub/Sub push endpoint (validates signature, audience, service account email).
- `GET /admin/alerts` (+ `.csv`) / `POST /admin/alerts/:id/ack` — List and acknowledge alerts.
- `GET /admin/exceptions` / `POST /admin/exceptions/:id/approve` | `reject` — Manage ceiling exception queue.
- `GET /obs/summary?days=30` — Estate-wide BI & KPI metrics.
- `POST /super/jobs/:name/run` — Trigger `spend-scan` or `budget-sync` on demand.

### 6.3 Configuration (`app-config.yaml`)
```yaml
gcpSpendProtection:
  mode: shadow                        # shadow (read-only/dry-run) | active
  mutationMode: api                   # api (direct Budgets API) | gitops (via gcp-core PR/MR)
  currency: EUR
  billingAccountId: ${GCP_BILLING_ACCOUNT_ID}

  pubsub:
    enabled: true
    expectedAudience: ${SPEND_PUSH_AUDIENCE}
    expectedServiceAccount: ${SPEND_PUSH_SA}

  billingExport:
    enabled: true
    bigqueryTable: "my-billing-project.billing_dataset.gcp_billing_export_v1_XXXXXX"
    location: EU
    scanScheduleCron: "20 */2 * * *"
    maxBytesBilled: "1073741824"      # 1 GiB safety cap per query

  environments:
    dev:
      defaultThreshold: 50
      maxSelfServiceThreshold: 500
      allowHardCap: true
      defaultHardCapMarginPct: 20
    staging:
      defaultThreshold: 200
      maxSelfServiceThreshold: 1500
      allowHardCap: true
      defaultHardCapMarginPct: 20
    prod:
      defaultThreshold: 1000
      maxSelfServiceThreshold: 5000
      allowHardCap: false             # Soft cap only by default in prod

  pacing:
    enabled: true
    mode: proportional                # proportional | weekly
    multiplier: 1.25                  # Alert if spendRatio > elapsedMonthRatio * 1.25
    maxWeeklySharePct: 25             # Used when mode = weekly
    minCostFloor: 50

  growthDetection:
    baselineDays: 28
    minBaselineDays: 7
    minCost24h: 50
    criticalMinCost24h: 150
    criticalGrowthFactor: 10
    warningGrowthFactor: 3
    minRobustZ: 3.5
    criticalDoublingHours: 6

  enforcement:
    defaultProvider: gcp-native-spend-cap   # gcp-native-spend-cap | reversible-workload-stop | webhook | dry-run
```

---

## 7. Testing, Simulator & Delivery Milestones
- **Synthetic Cost Simulator:** Built-in generator producing normal, pacing-violation, and exponential-explosion fixtures for local dev and automated tests.
- **Milestones:**
  - **M1:** Backend core, PostgreSQL schema, `gcp-core` scoping integration, BigQuery billing export scan, pacing + MAD growth engine, OIDC Pub/Sub push receiver.
  - **M2:** End-User Self-Service UI (project spend list, threshold/pacing/cap configurator, exception request flow, Budgets API / GitOps sync).
  - **M3:** Admin Operations UI (alert triage & acknowledgement, exception approvals, environment policy management, reversible hard-cap providers & dry-run switch).
  - **M4:** BI / KPI Reporting UI, CSV exports, OpenAPI spec, E2E PostgreSQL tests, Apache-2.0 documentation.
