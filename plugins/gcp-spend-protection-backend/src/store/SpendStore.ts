import type { CloudBillingBudget } from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import {
  acknowledgeAlert as acknowledgeTransition,
  AlertSignal,
  AlertStatus,
  alertDedupKey,
  applySignal,
  ApplySignalResult,
  CapMode,
  PacingConfig,
  resolveIfStale,
  SignalType,
  SpendAlert,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import { Knex } from 'knex';

/** A project's spend policy (spec §6.1 `spend_project_policies`). */
export interface ProjectPolicy {
  projectId: string;
  environment: string | null;
  monthlyThreshold: number;
  currency: string | null;
  capMode: CapMode;
  hardCapMarginPct: number | null;
  enforcementProvider: string | null;
  pacingEnabled: boolean;
  pacingConfig: Partial<PacingConfig> | null;
  /** `billingAccounts/<id>/budgets/<budget-id>` of the Cloud Billing budget mirrored for this project. */
  budgetResourceName: string | null;
  isCapped?: boolean;
  cappedAt?: Date | null;
  updatedBy: string;
  /** The last save was FinOps' (`gcp.spend.admin.manage`). */
  savedByAdmin?: boolean;
  updatedAt: Date;
  /** The next budget sync may write the saved amount: it is not the one last written. Read only. */
  amountToWrite?: boolean;
  /** What Google's budget holds instead of the saved amount, changed outside Backstage. */
  googleAmount?: string | null;
}

/**
 * A budget this installation created (`name` null: about to create, the answer not recorded) or adopted from
 * `budgets.adopt`; `installation` as in #95, so a copy of the database served elsewhere proves nothing.
 */
export interface BudgetProof {
  name: string | null;
  body: CloudBillingBudget;
  installation: string;
  adopted: boolean;
  /** When it was recorded (read only). */
  at?: Date;
}

export interface BudgetEventRecord {
  messageId: string;
  projectId: string | null;
  budgetId: string;
  costAmount: number;
  budgetAmount: number;
  thresholdPct: number | null;
  kind: string;
  receivedAt: Date;
  /**
   * Refused notifications of the same kind (reason, project, budget id) that were acknowledged without a row since the
   * previous one stored (#78); 0 for a notification tied to a project.
   */
  suppressedBefore?: number;
}

export interface StoredAlert extends SpendAlert {
  id: number;
}

export interface AlertFilter {
  projectIds?: string[];
  status?: AlertStatus[];
  signalTypes?: SignalType[];
}

export type StoreAckResult =
  | { ok: true; alert: StoredAlert }
  | { ok: false; error: 'not_found' | 'note_required' | 'invalid_transition' };

export interface ThresholdRequest {
  id: number;
  projectId: string;
  requesterEmail: string;
  requestedThreshold: number;
  requestedCapMode: CapMode;
  requestedMarginPct: number | null;
  justification: string;
  /** `SETTLED`: closed without a decision, FinOps having settled it by saving the policy (#160). */
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'SETTLED';
  decidedBy: string | null;
  decisionReason: string | null;
  createdAt: Date;
  decidedAt: Date | null;
  /** The ITSM ticket of the request, when one was opened. */
  ticketKey?: string | null;
  ticketUrl?: string | null;
}

export interface SpendStore {
  getPolicy(projectId: string): Promise<ProjectPolicy | undefined>;
  listPolicies(projectIds?: string[]): Promise<ProjectPolicy[]>;
  /**
   * Creates the project's PENDING request, or updates it when the same requester has one (one pending request per
   * project). A pending request of another requester is never overwritten: `conflict: true`, nothing changes.
   */
  createThresholdRequest(
    request: Pick<
      ThresholdRequest,
      | 'projectId'
      | 'requesterEmail'
      | 'requestedThreshold'
      | 'requestedCapMode'
      | 'requestedMarginPct'
      | 'justification'
      | 'createdAt'
    >,
  ): Promise<{ id: number; updated: boolean; conflict: boolean }>;
  listThresholdRequests(filter?: {
    projectIds?: string[];
    status?: ThresholdRequest['status'][];
    requesterEmail?: string;
  }): Promise<ThresholdRequest[]>;
  /** Every project with a policy or cached daily costs, sorted, once each (the admin's "all projects"). */
  knownProjectIds(): Promise<string[]>;
  /** Saves a policy. The budget resource name is only set on insert: afterwards only the budget-sync job sets it. */
  upsertPolicy(policy: ProjectPolicy): Promise<void>;
  /**
   * What the budget sync knows of the amount. `written`: the saved amount it wrote; null asks for the saved amount to
   * be written again. A save made meanwhile holds another amount, so it stays to be written.
   */
  amountState(
    projectId: string,
    state: {
      written?: { amount: number; currency: string | null } | null;
      googleAmount?: string | null;
    },
  ): Promise<void>;
  /** Forgets the record of a creation that Google refused outright: nothing was made. */
  forgetBudgetCreation(projectId: string): Promise<void>;
  /**
   * Records the Cloud Billing budget of the project. With `expected` (the value the caller read, `null` for none) it
   * is a compare-and-set: false, and nothing written, when another writer changed it meanwhile.
   */
  setBudgetResource(
    projectId: string,
    resourceName: string,
    expected?: string | null,
  ): Promise<boolean>;
  /**
   * Whether `budgetId` is a budget id the project used before: a notification of it was tied to `projectId`, or the
   * project's record held it and was then replaced (#41).
   */
  budgetWasTiedTo(projectId: string, budgetId: string): Promise<boolean>;
  /** The proof of where the project's latest budget comes from (#117). */
  budgetCreation(projectId: string): Promise<BudgetProof | undefined>;
  saveBudgetCreation(
    projectId: string,
    proof: BudgetProof,
    at: Date,
  ): Promise<void>;
  findPolicyByBudgetId(budgetId: string): Promise<ProjectPolicy | undefined>;
  hasBudgetEvent(messageId: string): Promise<boolean>;
  recordBudgetEvent(
    event: BudgetEventRecord,
  ): Promise<'inserted' | 'duplicate'>;
  applyAlertSignal(
    signal: AlertSignal,
  ): Promise<ApplySignalResult & { id: number }>;
  /**
   * Stores a Pub/Sub budget message and applies its signals in one transaction: a redelivery (even concurrent) is
   * `duplicate` and applies nothing; a failing signal rolls the event back, so the redelivery is processed again.
   */
  recordBudgetNotification(
    event: BudgetEventRecord,
    signals: AlertSignal[],
  ): Promise<'inserted' | 'duplicate'>;
  getAlert(id: number): Promise<StoredAlert | undefined>;
  listAlerts(filter?: AlertFilter): Promise<StoredAlert[]>;
  acknowledgeAlert(
    id: number,
    actorEmail: string,
    note: string,
    now: Date,
  ): Promise<StoreAckResult>;
  resolveStaleAlerts(
    now: Date,
    currentPeriodKey: string,
    quietHours: number,
  ): Promise<number>;
  /** Replaces the cached days from the earliest one just read with those; nothing when there are none. */
  replaceDailyCosts(
    today: string,
    rows: Parameters<SpendStore['upsertDailyCosts']>[0],
  ): Promise<void>;
  upsertDailyCosts(
    rows: Array<{ projectId: string; usageDate: string; netCost: number }>,
  ): Promise<void>;
  upsertHourlyCosts(
    rows: Array<{ projectId: string; hourStart: Date; netCost: number }>,
  ): Promise<void>;
  upsertTopSkus(
    rows: Array<{
      projectId: string;
      usageDate: string;
      serviceId: string;
      skuId: string;
      serviceDescription: string | null;
      skuDescription: string | null;
      netCost: number;
    }>,
  ): Promise<void>;
  /** Per project, the services of the latest top-services snapshot, by net cost (highest first). */
  topServices(
    projectIds: string[],
  ): Promise<
    Record<
      string,
      Array<{ serviceId: string; description: string | null; netCost: number }>
    >
  >;
  dailyCosts(
    projectId: string,
    fromDate: string,
    toDate: string,
  ): Promise<Array<{ usageDate: string; netCost: number }>>;
  hourlyCosts(
    projectId: string,
    from: Date,
    to: Date,
  ): Promise<Array<{ hourStart: Date; netCost: number }>>;
  purgeRetention(
    now: Date,
  ): Promise<{ daily: number; hourly: number; topSkus: number }>;
  startJobRun(jobName: string, now: Date): Promise<number>;
  /** Of the finished runs of a job: how the last one ended, and when one last succeeded. */
  jobHistory(
    jobName: string,
  ): Promise<{ lastStatus?: string; succeededAt?: Date }>;
  finishJobRun(
    id: number,
    status: 'succeeded' | 'failed' | 'skipped',
    now: Date,
    details?: Record<string, unknown>,
  ): Promise<void>;
  setState(key: string, value: unknown, now: Date): Promise<void>;
  getState<T = unknown>(key: string): Promise<T | undefined>;
}

/** Retention of the cached billing export slices (spec §6.1). */
export const RETENTION = { dailyDays: 90, hourlyHours: 72 } as const;

const num = (v: unknown): number =>
  v === null || v === undefined ? 0 : Number(v);
const budgetIdOf = (resourceName: string | null) =>
  resourceName ? resourceName.split('/').pop() ?? null : null;

function toPolicy(r: any): ProjectPolicy {
  return {
    projectId: r.project_id,
    environment: r.environment,
    monthlyThreshold: num(r.monthly_threshold),
    currency: r.currency,
    capMode: r.cap_mode,
    hardCapMarginPct: r.hard_cap_margin_pct,
    enforcementProvider: r.enforcement_provider,
    pacingEnabled: r.pacing_enabled,
    pacingConfig: r.pacing_config_json,
    budgetResourceName: r.budget_resource_name,
    isCapped: r.is_capped,
    cappedAt: r.capped_at,
    updatedBy: r.updated_by,
    savedByAdmin: r.saved_by_admin,
    updatedAt: r.updated_at,
    amountToWrite:
      r.synced_amount === null ||
      Number(r.synced_amount) !== Number(r.monthly_threshold) ||
      r.synced_currency !== r.currency,
    googleAmount: r.google_amount,
  };
}

function toAlert(r: any): StoredAlert {
  return {
    id: Number(r.id),
    dedupKey: r.dedup_key,
    projectId: r.project_id,
    signalType: r.signal_type,
    severity: r.severity,
    periodKey: r.period_key,
    thresholdPct: r.threshold_pct ?? undefined,
    basis: r.basis ?? undefined,
    status: r.status,
    currentCost: num(r.current_cost),
    occurrences: r.occurrences,
    openedAt: r.opened_at,
    lastSignalAt: r.last_signal_at,
    acknowledgedAt: r.acked_at ?? undefined,
    ackedBy: r.acked_by ?? undefined,
    ackedNote: r.acked_note ?? undefined,
    resolvedAt: r.resolved_at ?? undefined,
    resolution: r.resolution ?? undefined,
    details: r.details_json ?? {},
  };
}

function alertRow(a: SpendAlert) {
  return {
    dedup_key: a.dedupKey,
    project_id: a.projectId,
    signal_type: a.signalType,
    severity: a.severity,
    period_key: a.periodKey,
    threshold_pct: a.thresholdPct ?? null,
    basis: a.basis ?? null,
    status: a.status,
    current_cost: a.currentCost,
    details_json: JSON.stringify(a.details ?? {}),
    occurrences: a.occurrences,
    opened_at: a.openedAt,
    last_signal_at: a.lastSignalAt,
    acked_at: a.acknowledgedAt ?? null,
    acked_by: a.ackedBy ?? null,
    acked_note: a.ackedNote ?? null,
    resolved_at: a.resolvedAt ?? null,
    resolution: a.resolution ?? null,
  };
}

const UNIQUE_VIOLATION = '23505';

function budgetEventRow(e: BudgetEventRecord) {
  return {
    message_id: e.messageId,
    project_id: e.projectId,
    budget_id: e.budgetId,
    cost_amount: e.costAmount,
    budget_amount: e.budgetAmount,
    threshold_pct: e.thresholdPct,
    kind: e.kind,
    received_at: e.receivedAt,
    suppressed_before: e.suppressedBefore ?? 0,
  };
}

/** PostgreSQL implementation of the store (Knex). Audit and enforcement logs have no update or delete here. */
export function createSpendStore(knex: Knex): SpendStore {
  // `conn.transaction` is a transaction on `knex` and a savepoint inside an outer transaction, so a unique violation
  // rolls back only this attempt and the retry can run in the same outer transaction.
  async function applyOnce(signal: AlertSignal, conn: Knex | Knex.Transaction) {
    return conn.transaction(async trx => {
      const key = alertDedupKey(signal);
      const active = await trx('spend_alerts')
        .where({ dedup_key: key })
        .whereNot({ status: 'RESOLVED' })
        .forUpdate()
        .first();
      const result = applySignal(active ? toAlert(active) : undefined, signal);
      if (result.action === 'create') {
        const [row] = await trx('spend_alerts')
          .insert(alertRow(result.alert))
          .returning('id');
        return { ...result, id: Number(row.id ?? row) };
      }
      await trx('spend_alerts')
        .where({ id: active.id })
        .update(alertRow(result.alert));
      return { ...result, id: Number(active.id) };
    });
  }

  // Two concurrent first signals both see no active row; the partial unique index rejects the second insert, which
  // is retried and then finds the row (and locks it) as an update.
  async function applyWithRetry(
    signal: AlertSignal,
    conn: Knex | Knex.Transaction,
  ): Promise<ApplySignalResult & { id: number }> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await applyOnce(signal, conn);
      } catch (e: any) {
        if (e?.code !== UNIQUE_VIOLATION || attempt >= 3) throw e;
      }
    }
  }

  return {
    async getPolicy(projectId) {
      const r = await knex('spend_project_policies')
        .where({ project_id: projectId })
        .first();
      return r ? toPolicy(r) : undefined;
    },
    async listPolicies(projectIds) {
      const q = knex('spend_project_policies')
        .select('*')
        .orderBy('project_id');
      if (projectIds) q.whereIn('project_id', projectIds);
      return (await q).map(toPolicy);
    },
    async createThresholdRequest(r) {
      const { rows } = await knex.raw(
        `INSERT INTO spend_threshold_requests
           (project_id, requester_email, requested_threshold, requested_cap_mode, requested_margin_pct,
            justification, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?)
         ON CONFLICT (project_id) WHERE status = 'PENDING' DO UPDATE SET
           requester_email = EXCLUDED.requester_email,
           requested_threshold = EXCLUDED.requested_threshold,
           requested_cap_mode = EXCLUDED.requested_cap_mode,
           requested_margin_pct = EXCLUDED.requested_margin_pct,
           justification = EXCLUDED.justification,
           created_at = EXCLUDED.created_at,
           notified_at = NULL,
           mail_sent_at = NULL,
           mail_skipped_at = NULL,
           mail_skipped_reason = NULL,
           itsm_recorded_at = NULL,
           notify_failed_at = NULL,
           notify_failed_reason = NULL,
           notification_attempts = 0,
           notification_next_at = NULL
         WHERE spend_threshold_requests.requester_email = EXCLUDED.requester_email
         RETURNING id, (xmax <> 0) AS updated`,
        [
          r.projectId,
          r.requesterEmail,
          r.requestedThreshold,
          r.requestedCapMode,
          r.requestedMarginPct,
          r.justification,
          r.createdAt,
        ],
      );
      if (rows.length === 0) {
        // Another requester's request is pending (the WHERE of DO UPDATE kept it): report it, change nothing.
        const pending = await knex('spend_threshold_requests')
          .where({ project_id: r.projectId, status: 'PENDING' })
          .first('id');
        return { id: Number(pending.id), updated: false, conflict: true };
      }
      return {
        id: Number(rows[0].id),
        updated: rows[0].updated === true,
        conflict: false,
      };
    },
    async listThresholdRequests(filter = {}) {
      const q = knex('spend_threshold_requests').select('*').orderBy('id');
      if (filter.projectIds) q.whereIn('project_id', filter.projectIds);
      if (filter.status) q.whereIn('status', filter.status);
      if (filter.requesterEmail) {
        q.where('requester_email', filter.requesterEmail);
      }
      return (await q).map(r => ({
        id: Number(r.id),
        projectId: r.project_id,
        requesterEmail: r.requester_email,
        requestedThreshold: num(r.requested_threshold),
        requestedCapMode: r.requested_cap_mode,
        requestedMarginPct: r.requested_margin_pct,
        justification: r.justification,
        status: r.status,
        decidedBy: r.decided_by,
        decisionReason: r.decision_reason,
        createdAt: new Date(r.created_at),
        decidedAt: r.decided_at ? new Date(r.decided_at) : null,
        ticketKey: r.itsm_ticket_key,
        ticketUrl: r.itsm_ticket_url,
      }));
    },
    async knownProjectIds() {
      const rows = await knex
        .select('project_id')
        .from('spend_project_policies')
        .union(qb => qb.select('project_id').from('spend_cost_daily'))
        .orderBy('project_id');
      return rows.map((r: { project_id: string }) => r.project_id);
    },
    async upsertPolicy(p) {
      await knex('spend_project_policies')
        .insert({
          project_id: p.projectId,
          environment: p.environment,
          monthly_threshold: p.monthlyThreshold,
          currency: p.currency,
          cap_mode: p.capMode,
          hard_cap_margin_pct: p.hardCapMarginPct,
          enforcement_provider: p.enforcementProvider,
          pacing_enabled: p.pacingEnabled,
          pacing_config_json: p.pacingConfig
            ? JSON.stringify(p.pacingConfig)
            : null,
          budget_resource_name: p.budgetResourceName,
          budget_id: budgetIdOf(p.budgetResourceName),
          is_capped: p.isCapped ?? false,
          capped_at: p.cappedAt ?? null,
          updated_by: p.updatedBy,
          saved_by_admin: p.savedByAdmin ?? false,
          updated_at: p.updatedAt,
        })
        .onConflict('project_id')
        .merge([
          'environment',
          'monthly_threshold',
          'currency',
          'cap_mode',
          'hard_cap_margin_pct',
          'enforcement_provider',
          'pacing_enabled',
          'pacing_config_json',
          'updated_by',
          'saved_by_admin',
          'updated_at',
        ]);
    },
    async amountState(projectId, { written, googleAmount }) {
      const patch = {
        ...(written === undefined
          ? {}
          : {
              synced_amount: written?.amount ?? null,
              synced_currency: written?.currency ?? null,
            }),
        ...(googleAmount === undefined ? {} : { google_amount: googleAmount }),
      };
      await knex('spend_project_policies')
        .where({ project_id: projectId })
        .update(patch);
    },
    async forgetBudgetCreation(projectId) {
      await knex('spend_budget_creations')
        .where({ project_id: projectId })
        .delete();
    },
    async setBudgetResource(projectId, resourceName, expected) {
      return knex.transaction(async trx => {
        const row = await trx('spend_project_policies')
          .where({ project_id: projectId })
          .forUpdate()
          .first('budget_resource_name', 'budget_id');
        if (!row) return false;
        const current: string | null = row.budget_resource_name ?? null;
        if (expected !== undefined && current !== expected) return false;
        await trx('spend_project_policies')
          .where({ project_id: projectId })
          .update({
            budget_resource_name: resourceName,
            budget_id: budgetIdOf(resourceName),
          });
        // What the plugin recorded of the previous budget's alerts (#112) is not true of the new one.
        if (current !== null && current !== resourceName) {
          await trx('spend_alert_contacts')
            .where({ project_id: projectId })
            .update({
              linked_channels: '[]',
              foreign_channels: 0,
              foreign_channel_ids: '[]',
              defaults_off_channels: null,
            });
        }
        // The replaced id is remembered (#41), so it is never tied back from a notification while its replacement
        // stands, even when it never notified.
        if (current !== null && current !== resourceName && row.budget_id) {
          await trx('spend_budget_replaced')
            .insert({
              project_id: projectId,
              budget_id: row.budget_id,
              replaced_at: trx.fn.now(),
            })
            .onConflict(['project_id', 'budget_id'])
            .ignore();
        }
        return true;
      });
    },
    async budgetCreation(projectId) {
      const row = await knex('spend_budget_creations')
        .where({ project_id: projectId })
        .first();
      return row
        ? {
            name: row.budget_name,
            body: row.body,
            installation: row.installation,
            adopted: row.adopted,
            at: row.updated_at,
          }
        : undefined;
    },
    async saveBudgetCreation(projectId, proof, at) {
      await knex('spend_budget_creations')
        .insert({
          project_id: projectId,
          budget_name: proof.name,
          body: JSON.stringify(proof.body),
          installation: proof.installation,
          adopted: proof.adopted,
          updated_at: at,
        })
        .onConflict('project_id')
        .merge([
          'budget_name',
          'body',
          'installation',
          'adopted',
          'updated_at',
        ]);
    },
    async budgetWasTiedTo(projectId, budgetId) {
      const replaced = await knex('spend_budget_replaced')
        .where({ project_id: projectId, budget_id: budgetId })
        .first('budget_id');
      if (replaced) return true;
      const r = await knex('spend_budget_events')
        .where({ project_id: projectId, budget_id: budgetId })
        .first('message_id');
      return Boolean(r);
    },
    async findPolicyByBudgetId(budgetId) {
      const r = await knex('spend_project_policies')
        .where({ budget_id: budgetId })
        .first();
      return r ? toPolicy(r) : undefined;
    },
    async hasBudgetEvent(messageId) {
      const r = await knex('spend_budget_events')
        .where({ message_id: messageId })
        .first('message_id');
      return Boolean(r);
    },
    async recordBudgetEvent(e) {
      const inserted = await knex('spend_budget_events')
        .insert(budgetEventRow(e))
        .onConflict('message_id')
        .ignore()
        .returning('message_id');
      return inserted.length > 0 ? 'inserted' : 'duplicate';
    },
    async applyAlertSignal(signal) {
      return applyWithRetry(signal, knex);
    },
    async recordBudgetNotification(e, signals) {
      return knex.transaction(async trx => {
        // A concurrent insert of the same message_id waits here until the first commits, then does nothing.
        const inserted = await trx('spend_budget_events')
          .insert(budgetEventRow(e))
          .onConflict('message_id')
          .ignore()
          .returning('message_id');
        if (inserted.length === 0) return 'duplicate' as const;
        for (const signal of signals) await applyWithRetry(signal, trx);
        return 'inserted' as const;
      });
    },
    async getAlert(id) {
      const r = await knex('spend_alerts').where({ id }).first();
      return r ? toAlert(r) : undefined;
    },
    async listAlerts(filter = {}) {
      const q = knex('spend_alerts').select('*').orderBy('id');
      if (filter.projectIds) q.whereIn('project_id', filter.projectIds);
      if (filter.status) q.whereIn('status', filter.status);
      if (filter.signalTypes) q.whereIn('signal_type', filter.signalTypes);
      return (await q).map(toAlert);
    },
    async acknowledgeAlert(id, actorEmail, note, now) {
      return knex.transaction(async trx => {
        const r = await trx('spend_alerts').where({ id }).forUpdate().first();
        if (!r) return { ok: false as const, error: 'not_found' as const };
        const t = acknowledgeTransition(toAlert(r), actorEmail, note, now);
        if (!t.ok) return t;
        await trx('spend_alerts').where({ id }).update(alertRow(t.alert));
        return { ok: true as const, alert: { ...t.alert, id: Number(id) } };
      });
    },
    async resolveStaleAlerts(now, currentPeriodKey, quietHours) {
      const rows = await knex('spend_alerts')
        .whereNot({ status: 'RESOLVED' })
        .select('*');
      let count = 0;
      for (const r of rows) {
        const res = resolveIfStale(
          toAlert(r),
          now,
          currentPeriodKey,
          quietHours,
        );
        if (!res.resolved) continue;
        // Guarded update: a signal that arrived meanwhile (newer last_signal_at) keeps the alert active.
        const n = await knex('spend_alerts')
          .where({ id: r.id, last_signal_at: r.last_signal_at })
          .whereNot({ status: 'RESOLVED' })
          .update({
            status: 'RESOLVED',
            resolved_at: now,
            resolution: res.alert.resolution,
          });
        count += n;
      }
      return count;
    },
    async upsertDailyCosts(rows) {
      if (rows.length === 0) return;
      await knex('spend_cost_daily')
        .insert(
          rows.map(r => ({
            project_id: r.projectId,
            usage_date: r.usageDate,
            net_cost: r.netCost,
          })),
        )
        .onConflict(['project_id', 'usage_date'])
        .merge(['net_cost']);
    },
    async replaceDailyCosts(today, rows) {
      // Replaced from the first day the export answered: what it no longer holds (nothing, or only recent days, when it
      // was recreated) stays cached.
      if (rows.length === 0) return;
      const from = rows.map(r => r.usageDate).sort()[0];
      await knex.transaction(async trx => {
        await trx('spend_cost_daily').where('usage_date', '>=', from).delete();
        // A snapshot dated after today was dated in UTC: it would hide today's.
        await trx('spend_top_skus').where('usage_date', '>', today).delete();
        await createSpendStore(trx).upsertDailyCosts(rows);
      });
    },
    async upsertHourlyCosts(rows) {
      if (rows.length === 0) return;
      await knex('spend_cost_hourly')
        .insert(
          rows.map(r => ({
            project_id: r.projectId,
            hour_start: r.hourStart,
            net_cost: r.netCost,
          })),
        )
        .onConflict(['project_id', 'hour_start'])
        .merge(['net_cost']);
    },
    async upsertTopSkus(rows) {
      if (rows.length === 0) return;
      await knex('spend_top_skus')
        .insert(
          rows.map(r => ({
            project_id: r.projectId,
            usage_date: r.usageDate,
            service_id: r.serviceId,
            sku_id: r.skuId,
            service_description: r.serviceDescription,
            sku_description: r.skuDescription,
            net_cost: r.netCost,
          })),
        )
        .onConflict(['project_id', 'usage_date', 'service_id', 'sku_id'])
        .merge(['net_cost', 'service_description', 'sku_description']);
    },
    async topServices(projectIds) {
      if (projectIds.length === 0) return {};
      const rows = await knex('spend_top_skus as t')
        .select(
          't.project_id',
          't.service_id',
          't.service_description',
          't.net_cost',
        )
        .whereIn('t.project_id', projectIds)
        .andWhere('t.sku_id', '*')
        .andWhere(
          't.usage_date',
          knex('spend_top_skus as l')
            .max('l.usage_date')
            .whereRaw('l.project_id = t.project_id')
            .andWhere('l.sku_id', '*'),
        )
        .orderBy([
          { column: 't.project_id' },
          { column: 't.net_cost', order: 'desc' },
        ]);
      const out: Record<
        string,
        Array<{
          serviceId: string;
          description: string | null;
          netCost: number;
        }>
      > = {};
      for (const r of rows) {
        const list = (out[r.project_id] ??= []);
        if (list.length < 3) {
          list.push({
            serviceId: r.service_id,
            description: r.service_description ?? null,
            netCost: num(r.net_cost),
          });
        }
      }
      return out;
    },
    async dailyCosts(projectId, fromDate, toDate) {
      const rows = await knex('spend_cost_daily')
        .where({ project_id: projectId })
        .whereBetween('usage_date', [fromDate, toDate])
        .orderBy('usage_date')
        // As text: the driver would make the day a local midnight (one day early east of UTC once in UTC).
        .select(knex.raw('usage_date::text as day'), 'net_cost');
      return rows.map(r => ({
        usageDate: String(r.day),
        netCost: num(r.net_cost),
      }));
    },
    async hourlyCosts(projectId, from, to) {
      const rows = await knex('spend_cost_hourly')
        .where({ project_id: projectId })
        .where('hour_start', '>=', from)
        .where('hour_start', '<', to)
        .orderBy('hour_start')
        .select('hour_start', 'net_cost');
      return rows.map(r => ({
        hourStart: new Date(r.hour_start),
        netCost: num(r.net_cost),
      }));
    },
    async purgeRetention(now) {
      const dailyCut = new Date(
        now.getTime() - RETENTION.dailyDays * 86_400_000,
      )
        .toISOString()
        .slice(0, 10);
      const hourlyCut = new Date(
        now.getTime() - RETENTION.hourlyHours * 3_600_000,
      );
      const daily = await knex('spend_cost_daily')
        .where('usage_date', '<', dailyCut)
        .delete();
      const hourly = await knex('spend_cost_hourly')
        .where('hour_start', '<', hourlyCut)
        .delete();
      const topSkus = await knex('spend_top_skus')
        .where('usage_date', '<', dailyCut)
        .delete();
      return { daily, hourly, topSkus };
    },
    async startJobRun(jobName, now) {
      const [row] = await knex('spend_job_runs')
        .insert({ job_name: jobName, started_at: now, status: 'running' })
        .returning('id');
      return Number(row.id ?? row);
    },
    async jobHistory(jobName) {
      const finished = () =>
        knex('spend_job_runs')
          .where({ job_name: jobName })
          .whereNotNull('finished_at')
          .orderBy('finished_at', 'desc')
          .orderBy('id', 'desc');
      const last = await finished().first('status');
      const good = await finished()
        .where({ status: 'succeeded' })
        .first('finished_at');
      return {
        ...(last ? { lastStatus: last.status } : {}),
        ...(good ? { succeededAt: new Date(good.finished_at) } : {}),
      };
    },
    async finishJobRun(id, status, now, details) {
      await knex('spend_job_runs')
        .where({ id })
        .update({
          status,
          finished_at: now,
          details_json: details ? JSON.stringify(details) : null,
        });
    },
    async setState(key, value, now) {
      await knex('spend_state')
        .insert({ key, value_json: JSON.stringify(value), updated_at: now })
        .onConflict('key')
        .merge();
    },
    async getState<T>(key: string) {
      const r = await knex('spend_state').where({ key }).first();
      return r ? (r.value_json as T) : undefined;
    },
  };
}
