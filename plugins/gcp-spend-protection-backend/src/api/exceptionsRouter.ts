/**
 * The FinOps queue of exception requests (spec §6.2 `GET /admin/exceptions`, `approve`, `reject`, #21). Needs
 * `gcp.spend.admin.manage`. Nobody decides their own request. An approval saves the policy as any other change.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import {
  GcpCoreError,
  toErrorBody,
} from '@gcp-backstage/backstage-plugin-gcp-core-common';
import {
  billingDay,
  EnvironmentPolicy,
  evaluatePolicyChange,
  gcpSpendAdminManagePermission,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import express from 'express';
import Router from 'express-promise-router';
import { z } from 'zod';
import { savePolicy } from '../store/savePolicy';
import type {
  ProjectPolicy,
  SpendStore,
  ThresholdRequest,
} from '../store/SpendStore';
import type { TransactionalWrites } from '../store/transactionalWrites';
import type { RequestAccess } from './projectsRouter';

export interface ExceptionsRouterDeps {
  logger: LoggerService;
  now: () => Date;
  currency?: string;
  access: RequestAccess;
  store: Pick<SpendStore, 'listThresholdRequests' | 'getPolicy'>;
  environments: Readonly<Record<string, EnvironmentPolicy>>;
  environmentOf(projectId: string): Promise<string | undefined>;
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
const alreadyDecided = () =>
  new Refused(409, 'ALREADY_DECIDED', 'the request is already decided');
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
    if (request.requesterEmail === who.email) {
      throw new Refused(
        403,
        'OWN_REQUEST',
        'somebody else has to decide your own request',
      );
    }
    if (request.status !== 'PENDING') throw alreadyDecided();
    if (versionOf(request) !== read) throw requestChanged();
    return { who, request };
  }

  /** Why the conditional update of a decision matched nothing. */
  async function lost(id: number): Promise<Refused> {
    const now = (await deps.store.listThresholdRequests()).find(
      r => r.id === id,
    );
    return now?.status === 'PENDING' ? requestChanged() : alreadyDecided();
  }

  async function tell() {
    try {
      await deps.tell();
    } catch (e) {
      deps.logger.warn(`decision saved, its mail waits for spend-notify: ${e}`);
    }
  }

  router.get(
    '/v1/admin/exceptions',
    guarded(async (req, res) => {
      const who = await deps.access.identify(req);
      const pending = await deps.store.listThresholdRequests({
        status: ['PENDING'],
      });
      const requests = [];
      for (const r of pending) {
        const current = await deps.store.getPolicy(r.projectId);
        const environment =
          (await deps.environmentOf(r.projectId)) ?? current?.environment ?? '';
        requests.push({
          id: r.id,
          version: versionOf(r),
          projectId: r.projectId,
          requesterEmail: r.requesterEmail,
          requestedThreshold: r.requestedThreshold,
          requestedCapMode: r.requestedCapMode,
          requestedMarginPct: r.requestedMarginPct,
          justification: r.justification,
          createdAt: versionOf(r),
          currentThreshold: current?.monthlyThreshold ?? null,
          currentCapMode: current?.capMode ?? null,
          ceiling:
            deps.environments[environment]?.maxSelfServiceThreshold ?? null,
          currency: current?.currency ?? deps.currency ?? null,
          ownRequest: r.requesterEmail === who.email,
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
        (body.data.expiresOn && body.data.expiresOn < billingDay(now))
      ) {
        throw new Refused(400, 'INVALID_REQUEST', 'invalid approval');
      }
      const { who, request } = await decidable(req, body.data.version);
      const { projectId } = request;
      const environment =
        (await deps.environmentOf(projectId)) ??
        (await deps.store.getPolicy(projectId))?.environment ??
        '';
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
      const expiresOn = body.data.expiresOn ?? null;
      let waitsForMerge = false;
      await deps.writes(async tx => {
        await tx.capGate.lock(projectId);
        const current = await tx.store.getPolicy(projectId);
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
        waitsForMerge = await savePolicy(tx, next, {
          capAppliesOn: deps.capAppliesOn,
          actor: who.email,
          now,
        });
        await tx.outbox.queueBudgetSync(projectId, now);
        const currency = next.currency ?? '';
        const lines = [
          `${who.email} approved your request on ${projectId}: the monthly threshold is ${threshold} ${currency}.`,
          ...(threshold === request.requestedThreshold
            ? []
            : [`You asked for ${request.requestedThreshold} ${currency}.`]),
          ...(expiresOn ? [`It holds until ${expiresOn} included.`] : []),
          ...(waitsForMerge
            ? ['The hard cap applies once its change request is merged.']
            : []),
        ];
        await tx.decisions.record({
          requestId: request.id,
          projectId,
          approvedThreshold: threshold,
          expiresOn,
          previous: current
            ? {
                monthlyThreshold: current.monthlyThreshold,
                capMode: current.capMode,
                hardCapMarginPct: current.hardCapMarginPct,
                savedByAdmin: !!current.savedByAdmin,
              }
            : null,
          savedAt: now,
          mail: {
            to: request.requesterEmail,
            subject: `Budget exception approved for ${projectId}`,
            text: lines.join('\n'),
          },
        });
        await tx.audit.append({
          actor: who.email,
          action: 'threshold_request.approve',
          target: projectId,
          dryRun: false,
          details: {
            requestId: request.id,
            requestedThreshold: request.requestedThreshold,
            approvedThreshold: threshold,
            expiresOn,
            previousThreshold: current?.monthlyThreshold ?? null,
          },
        });
      });
      await tell();
      res.json({ outcome: 'approved', waitsForMerge });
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
          expiresOn: null,
          previous: null,
          savedAt: null,
          mail: {
            to: request.requesterEmail,
            subject: `Budget exception refused for ${request.projectId}`,
            text: `${who.email} refused your request of ${request.requestedThreshold} on ${request.projectId}.\nReason: ${reason}`,
          },
        });
        await tx.audit.append({
          actor: who.email,
          action: 'threshold_request.reject',
          target: request.projectId,
          reason,
          dryRun: false,
          details: { requestId: request.id },
        });
      });
      await tell();
      res.json({ outcome: 'rejected' });
    }),
  );

  return router;
}
