# Lot plan

The plan: scope, dependencies, model tier and priority of each lot. One lot = one milestone of the spec
([§7](spec/gcp-spend-protection-spec.md)) = one epic issue, its tasks are sub-issues. This file changes only when the
plan changes, **never to record progress**: progress lives in the issues and in the README progress block
(`.harness/docs/METHODOLOGY.md` §5). Decisions behind the plan: [`docs/adr/`](adr/README.md).

Difficulty is the model tier of the author (`.harness/docs/ORCHESTRATION.md` §2); the reviewer is always another
model. ★ marks the critical path.

| Lot | Milestone | Outcome | Depends on | Difficulty | Priority |
|---|---|---|---|---|---|
| ★ LOT-001 (#1) | M1 Backend core | Pure engines (pacing, growth, alert state machine, guardrails, cost simulator), PostgreSQL schema, gcp-core scoping, BigQuery billing export scan, OIDC Pub/Sub push receiver, scheduler jobs | gcp-core M1 (contracts and simulators) for the ports; engines have none | medium | P1 |
| ★ LOT-002 (#12) | M2 Self-service UI | Project spend list scoped by gcp-core, threshold / pacing / cap configurator, exception requests, Budgets API or GitOps sync | LOT-001 | medium | P1 |
| LOT-003 (#19) | M3 Admin operations | Alert triage and acknowledgement, exception approvals, environment policies, reversible hard-cap providers, shadow/active switch, circuit breaker | LOT-001, LOT-002 | hard | P2 |
| LOT-004 (#27) | M4 BI and release kit | KPI tiles and analytics views, audited CSV exports, OpenAPI spec, end-to-end PostgreSQL tests, documentation | LOT-003 | medium | P2 |

## Dependency graph

```text
gcp-core M1 ─► LOT-001 ─► LOT-002 ─► LOT-003 ─► LOT-004
              (engines start at once, the ports switch to gcp-core when its contracts land)
```

## Cross-cutting

- Adopter kit (`HOW_TO_INTEGRATE.md`, `templates/`, `docs/iam-permissions.md`) grows with each lot: a lot that adds
  a key, a permission or a route updates it in the same PR.
- Open decisions: ADR 0003 (native cap scope #32, Cloud Run zero #33) gates the providers of LOT-003, not
  LOT-001/002; ADR 0005 (#34) is followed as proposed until decided.
- Blocking security issues: #47 (bound the cost of the budget read-back) and #48 (notifications for a known budget
  id stay trusted) block LOT-003 (hard caps, enforcement); they do not block the LOT-002 merge
  (`docs/DECISIONS.md` › `security.enforcement-gate`). LOT-003 follows ADR 0003, amendment of 2026-12-14: no cap on a
  budget notification alone; the spend is re-read from the billing export before any enforcement.
