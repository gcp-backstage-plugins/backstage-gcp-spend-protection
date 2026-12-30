/**
 * The FinOps queue of exception requests (spec §6.2 `GET /admin/exceptions`, `approve`, `reject`, #21). Needs
 * `gcp.spend.admin.manage`. One may decide their own request: it is recorded as such in the audit log (`ownRequest`,
 * as the GCA plugin names it) and told to the other approvers. An approval saves the policy as any other change.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import {
  GcpCoreError,
  toErrorBody,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  addDays,
  billingDay,
  EnvironmentPolicy,
  evaluatePolicyChange,
  gcpSpendAdminManagePermission,
  stopsAt,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import express from 'express';
import Router from 'express-promise-router';
import { z } from 'zod';
import {
  ExceptionSettings,
  grantException,
  inForce,
  spendToDate,
  datedOf,
} from '../requests/exceptions';
import type {
  ProjectPolicy,
  SpendStore,
  ThresholdRequest,
} from '../store/SpendStore';
import { givenByPolicy, stoppedBy } from '../requests/settled';
import type { CapGateStore } from '../store/CapGateStore';
import type { CapStore } from '../store/CapStore';
import type { RequestDecisions } from '../store/RequestDecisions';
import type { TransactionalWrites } from '../store/transactionalWrites';
import { errorSummary } from '../util/errorSummary';
import type { RequestAccess } from './projectsRouter';

export interface ExceptionsRouterDeps {
  logger: LoggerService;
  now: () => Date;
  currency?: string;
  access: RequestAccess;
  store: Pick<SpendStore, 'listThresholdRequests' | 'getPolicy' | 'dailyCosts'>;
  environments: Readonly<Record<string, EnvironmentPolicy>>;
  decisions: Pick<RequestDecisions, 'active'>;
  capGate: Pick<CapGateStore, 'get'>;
  caps: Pick<CapStore, 'list'>;
  /** A reader of the inventory for one request: the inventory is read once, at the first project asked. */
  readProjects(): (
    projectId: string,
  ) => Promise<{ environment?: string } | undefined>;
  settings: ExceptionSettings & { maxDays: number };
  capAppliesOn: 'save' | 'merge';
  writes: TransactionalWrites;
  /** After a decision is saved: the requester is told. */
  tell(): Promise<void>;
}

const version = z.string().min(1).max(64);
const approveSchema = z.object({
  version,
  monthlyThreshold: z.number().finite().positive().optional(),
  expiresOn: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine(d => {
      const at = new Date(`${d}T00:00:00Z`);
      return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(d);
    })
    .optional(),
  overChange: z.boolean().optional(),
});
const settleSchema = z
  .object({
    version,
    /** What was read: nothing is closed if it is now otherwise. */
    given: z.boolean().optional(),
    /** Why, to the requester: needed when the policy in force does not give what was asked. */
    reason: z.string().trim().min(1).max(2000).optional(),
  })
  .refine(b => b.given !== undefined || b.reason !== undefined);
const rejectSchema = z.object({
  version,
  reason: z.string().trim().min(1).max(2000),
});

class Refused extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}
const alreadyDecided = (r?: ThresholdRequest) =>
  new Refused(
    409,
    'ALREADY_DECIDED',
    r?.decidedBy
      ? `the request of ${r.projectId} is already decided: ${
          {
            APPROVED: 'approved',
            REJECTED: 'refused',
            SETTLED: 'closed as settled',
            PENDING: 'pending',
          }[r.status]
        } by ${r.decidedBy}`
      : 'the request is already decided',
  );
const requestChanged = () =>
  new Refused(
    409,
    'REQUEST_CHANGED',
    'the requester changed the request: read it again',
  );

const versionOf = (r: ThresholdRequest) => r.createdAt.toISOString();

export function createExceptionsRouter(
  deps: ExceptionsRouterDeps,
): express.Router {
  const router = Router();
  router.use('/v1/admin', express.json({ limit: '64kb' }));

  const guarded =
    (fn: (req: express.Request, res: express.Response) => Promise<void>) =>
    async (req: express.Request, res: express.Response) => {
      try {
        if (
          !(await deps.access.isAllowed(req, gcpSpendAdminManagePermission))
        ) {
          throw new Refused(
            403,
            'FORBIDDEN',
            'gcp.spend.admin.manage is required',
          );
        }
        await fn(req, res);
      } catch (e) {
        if (e instanceof Refused) {
          res.status(e.status).json({
            error: { code: e.code, message: e.message, details: e.details },
          });
        } else if (e instanceof GcpCoreError) {
          res.status(e.status).json(toErrorBody(e));
        } else throw e;
      }
    };

  /** The pending request the caller may decide, as they read it. */
  async function decidable(req: express.Request, read: string) {
    const who = await deps.access.identify(req);
    const id = Number(req.params.id);
    const request = (await deps.store.listThresholdRequests()).find(
      r => r.id === id,
    );
    if (!request) throw new Refused(404, 'NOT_FOUND', 'request not found');
    if (request.status !== 'PENDING') throw alreadyDecided(request);
    if (versionOf(request) !== read) throw requestChanged();
    return { who, request };
  }

  /**
   * Whose request the decision is about, as its mail says it: `their own` when the approver asked for it, and then
   * the other approvers are told too.
   */
  function whose(request: ThresholdRequest, by: string) {
    const ownRequest = request.requesterEmail === by;
    return {
      ownRequest,
      their: ownRequest ? 'their own' : 'your',
      others: ownRequest
        ? deps.settings.finopsRecipients.filter(r => r !== by)
        : [],
    };
  }

  /** Why the conditional update of a decision matched nothing. */
  async function lost(id: number): Promise<Refused> {
    const now = (await deps.store.listThresholdRequests()).find(
      r => r.id === id,
    );
    return now?.status === 'PENDING' ? requestChanged() : alreadyDecided(now);
  }

  async function tell() {
    try {
      await deps.tell();
    } catch (e) {
      deps.logger.warn(
        `decision saved, its mail waits for spend-notify: ${errorSummary(e)}`,
      );
    }
  }

  router.get(
    '/v1/admin/exceptions',
    guarded(async (req, res) => {
      const who = await deps.access.identify(req);
      const pending = await deps.store.listThresholdRequests({
        status: ['PENDING'],
      });
      const lookup = deps.readProjects();
      const now = deps.now();
      const requests = [];
      for (const r of pending) {
        const current = await deps.store.getPolicy(r.projectId);
        let listed: string | undefined;
        let environmentKnown = true;
        try {
          listed = (await lookup(r.projectId))?.environment;
        } catch (e) {
          // The queue still opens: a request can be refused without it.
          environmentKnown = false;
          deps.logger.warn(`inventory not read: ${errorSummary(e)}`);
        }
        const environment = listed ?? current?.environment ?? '';
        const policy = deps.environments[environment];
        const marginPct =
          r.requestedCapMode === 'HARD'
            ? r.requestedMarginPct ?? policy?.defaultHardCapMarginPct ?? null
            : null;
        const active = await deps.decisions.active(r.projectId);
        const { base, running } = inForce(active, current);
        const stopped = stoppedBy(await deps.caps.list([r.projectId]));
        requests.push({
          id: r.id,
          version: versionOf(r),
          projectId: r.projectId,
          requesterEmail: r.requesterEmail,
          requestedThreshold: r.requestedThreshold,
          requestedCapMode: r.requestedCapMode,
          requestedMarginPct: marginPct,
          justification: r.justification,
          createdAt: versionOf(r),
          environment: environment || null,
          environmentKnown,
          spendToDate: await spendToDate(deps.store, r.projectId, now),
          currentThreshold: current?.monthlyThreshold ?? null,
          currentCapMode: current?.capMode ?? null,
          currentStopsAt: current ? stopsAt(current) : null,
          ceiling: policy?.maxSelfServiceThreshold ?? null,
          exceptions: {
            base: base && {
              monthlyThreshold: base.monthlyThreshold,
              capMode: base.capMode,
              hardCapMarginPct: base.hardCapMarginPct,
            },
            running: running.map(datedOf).map(d => ({
              expiresOn: d.expiresOn,
              monthlyThreshold: d.values.monthlyThreshold,
              capMode: d.values.capMode,
              hardCapMarginPct: d.values.hardCapMarginPct,
            })),
          },
          currency: current?.currency ?? deps.currency ?? null,
          lastDayMax: addDays(billingDay(now), deps.settings.maxDays),
          ownRequest: r.requesterEmail === who.email,
          stoppedBy: stopped,
          givenByPolicy: givenByPolicy({
            stopped,
            request: r,
            current,
            active,
            held: (await deps.capGate.get(r.projectId))?.inForce,
            environments: deps.environments,
          }),
          changedSince: !!current && current.updatedAt > r.createdAt,
          ticketKey: r.ticketKey ?? null,
          ticketUrl: r.ticketUrl ?? null,
        });
      }
      res.json({ requests });
    }),
  );

  router.post(
    '/v1/admin/exceptions/:id/approve',
    guarded(async (req, res) => {
      const body = approveSchema.safeParse(req.body);
      const now = deps.now();
      if (
        !body.success ||
        (body.data.expiresOn &&
          (body.data.expiresOn < billingDay(now) ||
            body.data.expiresOn >
              addDays(billingDay(now), deps.settings.maxDays)))
      ) {
        throw new Refused(400, 'INVALID_REQUEST', 'invalid approval');
      }
      const { who, request } = await decidable(req, body.data.version);
      const { projectId } = request;
      let listed: string | undefined;
      try {
        listed = (await deps.readProjects()(projectId))?.environment;
      } catch (e) {
        deps.logger.warn(`inventory not read: ${errorSummary(e)}`);
        throw new Refused(
          503,
          'UPSTREAM_UNAVAILABLE',
          "the project's environment cannot be read now: try again later, or reject",
        );
      }
      const environment =
        listed ?? (await deps.store.getPolicy(projectId))?.environment ?? '';
      const threshold =
        body.data.monthlyThreshold ?? request.requestedThreshold;
      const decision = evaluatePolicyChange({
        environments: deps.environments,
        isAdmin: true,
        request: {
          environment,
          monthlyThreshold: threshold,
          capMode: request.requestedCapMode,
          hardCapMarginPct: request.requestedMarginPct ?? undefined,
          // Confirmed by the requester: a hard cap request is not created without it.
          hardCapConfirmed: true,
        },
      });
      if (decision.outcome !== 'apply') {
        const reason =
          decision.outcome === 'reject' ? decision.error : decision.reason;
        throw new Refused(
          422,
          'POLICY_REJECTED',
          `the policy change is refused: ${reason}`,
          { reason },
        );
      }
      const { ownRequest, others } = whose(request, who.email);
      const expiresOn = body.data.expiresOn ?? null;
      const spent = await spendToDate(deps.store, projectId, now);
      let waitsForMerge = false;
      let previousThreshold: number | null = null;
      await deps.writes(async tx => {
        await tx.capGate.lock(projectId);
        const current = await tx.store.getPolicy(projectId);
        previousThreshold = current?.monthlyThreshold ?? null;
        if (
          current &&
          current.updatedAt > request.createdAt &&
          !body.data.overChange
        ) {
          throw new Refused(
            409,
            'POLICY_CHANGED',
            'the policy was saved after this request: approve over it, or reject',
          );
        }
        const decided = await tx.decisions.decide({
          requestId: request.id,
          createdAt: request.createdAt,
          status: 'APPROVED',
          by: who.email,
          reason: null,
          at: now,
        });
        if (!decided) throw await lost(request.id);
        const next: ProjectPolicy = {
          projectId,
          environment: environment || null,
          monthlyThreshold: threshold,
          currency: current?.currency ?? deps.currency ?? null,
          capMode: request.requestedCapMode,
          hardCapMarginPct: decision.hardCapMarginPct,
          enforcementProvider: current?.enforcementProvider ?? null,
          pacingEnabled: current?.pacingEnabled ?? true,
          pacingConfig: current?.pacingConfig ?? null,
          budgetResourceName: current?.budgetResourceName ?? null,
          isCapped: current?.isCapped ?? false,
          cappedAt: current?.cappedAt ?? null,
          updatedBy: who.email,
          savedByAdmin: true,
          updatedAt: now,
        };
        waitsForMerge = await grantException(tx, {
          requestId: request.id,
          requestedThreshold: request.requestedThreshold,
          requester: request.requesterEmail,
          by: who.email,
          others,
          current,
          next,
          expiresOn,
          spent,
          capAppliesOn: deps.capAppliesOn,
          settings: deps.settings,
          now,
        });
        await tx.outbox.queueBudgetSync(projectId, now);
        await tx.audit.append({
          actor: who.email,
          action: 'threshold_request.approve',
          target: projectId,
          dryRun: false,
          details: {
            requestId: request.id,
            ownRequest,
            requestedThreshold: request.requestedThreshold,
            approvedThreshold: threshold,
            expiresOn,
            previousThreshold,
          },
        });
      });
      await tell();
      res.json({ outcome: 'approved', waitsForMerge });
    }),
  );

  router.post(
    '/v1/admin/exceptions/:id/settle',
    guarded(async (req, res) => {
      const body = settleSchema.safeParse(req.body);
      if (!body.success) {
        throw new Refused(400, 'INVALID_REQUEST', 'invalid closing');
      }
      const { who, request } = await decidable(req, body.data.version);
      const { projectId } = request;
      const now = deps.now();
      const stopped = stoppedBy(await deps.caps.list([projectId]));
      await deps.writes(async tx => {
        await tx.capGate.lock(projectId);
        const current = await tx.store.getPolicy(projectId);
        const given = givenByPolicy({
          stopped,
          request,
          current,
          active: await tx.decisions.active(projectId),
          held: (await tx.capGate.get(projectId))?.inForce,
          environments: deps.environments,
        });
        if (body.data.given !== undefined && body.data.given !== given) {
          throw new Refused(
            409,
            'POLICY_CHANGED',
            'the policy changed since the queue was read',
          );
        }
        // Never a refusal in silence.
        const reason = given ? null : body.data.reason;
        if (reason === undefined) {
          throw new Refused(
            400,
            'REASON_REQUIRED',
            'the policy in force does not give what was asked: say why',
          );
        }
        const decided = await tx.decisions.decide({
          requestId: request.id,
          createdAt: request.createdAt,
          status: 'SETTLED',
          by: who.email,
          reason,
          at: now,
        });
        if (!decided) throw await lost(request.id);
        const currency = current?.currency ?? deps.currency ?? '';
        const asked = `${request.requestedThreshold} ${currency}`.trim();
        const { ownRequest, their, others } = whose(request, who.email);
        const closed = `${who.email} closed ${their} request of ${asked} on ${projectId}`;
        await tx.decisions.record({
          requestId: request.id,
          projectId,
          approvedThreshold: null,
          approvedCapMode: null,
          approvedMarginPct: null,
          expiresOn: null,
          previous: null,
          savedAt: null,
          mail: {
            to: request.requesterEmail,
            cc: others,
            subject: `Your budget request on ${projectId} is closed`,
            text: `${
              reason === null
                ? `${closed}: the policy in force already gives it.`
                : `${closed} without approving it.\nReason: ${reason}`
            }${
              deps.settings.shadow
                ? '\nThe plugin runs in shadow mode: nothing is written outside Backstage.'
                : ''
            }`,
          },
        });
        await tx.audit.append({
          actor: who.email,
          action: 'threshold_request.settle',
          target: projectId,
          ...(reason === null ? {} : { reason }),
          dryRun: false,
          details: {
            requestId: request.id,
            ownRequest,
            requestedThreshold: request.requestedThreshold,
            currentThreshold: current?.monthlyThreshold ?? null,
            given,
          },
        });
      });
      await tell();
      res.json({ outcome: 'settled' });
    }),
  );

  router.post(
    '/v1/admin/exceptions/:id/reject',
    guarded(async (req, res) => {
      const body = rejectSchema.safeParse(req.body);
      if (!body.success) {
        throw new Refused(400, 'INVALID_REQUEST', 'a reason is required');
      }
      const { who, request } = await decidable(req, body.data.version);
      const { reason } = body.data;
      const now = deps.now();
      const { ownRequest, their, others } = whose(request, who.email);
      await deps.writes(async tx => {
        const decided = await tx.decisions.decide({
          requestId: request.id,
          createdAt: request.createdAt,
          status: 'REJECTED',
          by: who.email,
          reason,
          at: now,
        });
        if (!decided) throw await lost(request.id);
        await tx.decisions.record({
          requestId: request.id,
          projectId: request.projectId,
          approvedThreshold: null,
          approvedCapMode: null,
          approvedMarginPct: null,
          expiresOn: null,
          previous: null,
          savedAt: null,
          mail: {
            to: request.requesterEmail,
            cc: others,
            subject: `Budget exception refused for ${request.projectId}`,
            text: `${who.email} refused ${their} request of ${
              request.requestedThreshold
            } on ${request.projectId}.\nReason: ${reason}${
              deps.settings.shadow
                ? '\nThe plugin runs in shadow mode: nothing is written outside Backstage.'
                : ''
            }`,
          },
        });
        await tx.audit.append({
          actor: who.email,
          action: 'threshold_request.reject',
          target: request.projectId,
          reason,
          dryRun: false,
          details: { requestId: request.id, ownRequest },
        });
      });
      await tell();
      res.json({ outcome: 'rejected' });
    }),
  );

  return router;
}
