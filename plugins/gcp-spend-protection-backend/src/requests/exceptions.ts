/**
 * What an approved exception does over time (#21). Exceptions can follow one another before the first ends. Each dated
 * one keeps what applied before the first of them (its base). While several run, the last one given applies; when the
 * last one that runs ends, the base comes back. A policy saved by a person since, an approval without a last day
 * included, ends this: nothing is restored over it.
 */
import type { LoggerService } from '@backstage/backend-plugin-api';
import type { NotificationProvider } from '@gcp-backstage/backstage-plugin-gcp-core-node';
import {
  addDays,
  billingDay,
  CapMode,
  EnvironmentPolicy,
  hardCapAmount,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type {
  Decision,
  DecisionMail,
  PreviousPolicy,
  RequestDecisions,
} from '../store/RequestDecisions';
import { savePolicy } from '../store/savePolicy';
import type { ProjectPolicy, SpendStore } from '../store/SpendStore';
import type {
  TransactionalWrites,
  TransactionalWriteScope,
} from '../store/transactionalWrites';
import { errorSummary } from '../util/errorSummary';

export const EXPIRY_ACTOR = 'system:spend-notify';

/** What a policy asks for, the part an exception changes. */
type Values = NonNullable<PreviousPolicy>;

export interface ExceptionSettings {
  capReturnReminderDays: number;
  finopsRecipients: string[];
  shadow: boolean;
}

export interface ExpiryDeps {
  store: Pick<SpendStore, 'dailyCosts' | 'getPolicy'>;
  decisions: RequestDecisions;
  writes: TransactionalWrites;
  environments: Readonly<Record<string, EnvironmentPolicy>>;
  capAppliesOn: 'save' | 'merge';
  settings: ExceptionSettings;
  notifications: NotificationProvider;
  logger: LoggerService;
  now: () => Date;
}

const valuesOf = (p: ProjectPolicy): Values => ({
  monthlyThreshold: p.monthlyThreshold,
  capMode: p.capMode,
  hardCapMarginPct: p.hardCapMarginPct,
  savedByAdmin: !!p.savedByAdmin,
});

/** The amount at which a project with these values is stopped; null: nothing stops it. */
export const stopsAt = (v: {
  monthlyThreshold: number;
  capMode: CapMode | null;
  hardCapMarginPct: number | null;
}): number | null =>
  v.capMode !== 'HARD' || v.hardCapMarginPct === null
    ? null
    : Math.round(hardCapAmount(v.monthlyThreshold, v.hardCapMarginPct) * 1e4) /
      1e4;

/** A hard cap stops sooner with `next` than with `current`: it comes back. */
const capReturns = (current: Values, next: Values) => {
  const to = stopsAt(next);
  const from = stopsAt(current);
  return to !== null && (from === null || to < from);
};

/** Before any policy: the highest a team may set itself, without a hard cap. */
const ceilingOf = (
  environment: string | null | undefined,
  environments: ExpiryDeps['environments'],
): Values | null => {
  const ceiling = environments[environment ?? '']?.maxSelfServiceThreshold;
  return ceiling === undefined
    ? null
    : {
        monthlyThreshold: ceiling,
        capMode: 'SOFT',
        hardCapMarginPct: null,
        savedByAdmin: false,
      };
};

/** Month-to-date net cost of the billing month. */
export async function spendToDate(
  store: Pick<SpendStore, 'dailyCosts'>,
  projectId: string,
  now: Date,
): Promise<number> {
  const today = billingDay(now);
  const days = await store.dailyCosts(
    projectId,
    `${today.slice(0, 7)}-01`,
    today,
  );
  return days.reduce((sum, d) => sum + d.netCost, 0);
}

const money = (v: number, currency: string | null) =>
  `${Math.round(v * 100) / 100} ${currency ?? ''}`.trim();

/** The sentence a hard cap that comes back is told with. */
const returning = (
  day: string,
  next: Values,
  spent: number,
  currency: string | null,
) => {
  const stop = stopsAt(next)!;
  return `On ${day} the hard cap comes back: the project stops when its spend of the month reaches ${money(
    stop,
    currency,
  )}. Spent so far this month: ${money(spent, currency)}.${
    spent >= stop ? ' That is already above it.' : ''
  }`;
};

const SHADOW =
  'The plugin runs in shadow mode: this is recorded in Backstage, nothing is written outside it and no cap acts.';

const shadowed = (lines: string[], shadow: boolean) =>
  [...lines, ...(shadow ? [SHADOW] : [])].join('\n');

/** The exceptions the saved policy comes from, and what applied before the first of them; null: no policy. */
export function inForce(
  active: Decision[],
  current: ProjectPolicy | undefined,
): { running: Decision[]; base: PreviousPolicy } {
  const running = current
    ? active.filter(d => d.savedAt?.getTime() === current.updatedAt.getTime())
    : [];
  if (running.length) return { running, base: running[0].previous };
  return { running, base: current ? valuesOf(current) : null };
}

/**
 * Saves an approval inside `tx`, with what its end will need, and the mail its requester is owed. Those whose
 * exception still ran are told what replaces it.
 */
export async function grantException(
  tx: TransactionalWriteScope,
  grant: {
    requestId: number;
    requestedThreshold: number;
    requester: string;
    by: string;
    current: ProjectPolicy | undefined;
    next: ProjectPolicy;
    expiresOn: string | null;
    spent: number;
    capAppliesOn: 'save' | 'merge';
    settings: ExceptionSettings;
    now: Date;
  },
): Promise<boolean> {
  const { current, next, expiresOn, now, settings } = grant;
  const { projectId, currency } = next;
  const { running, base } = inForce(
    await tx.decisions.active(projectId),
    current,
  );

  const waitsForMerge = await savePolicy(tx, next, {
    capAppliesOn: grant.capAppliesOn,
    actor: grant.by,
    now,
  });
  // A dated one stacks on those that run; one without a last day replaces them.
  if (expiresOn) {
    await tx.decisions.retouch(
      running.map(d => d.requestId),
      now,
    );
  }

  const lastDay = expiresOn ? addDays(expiresOn, 1) : null;
  const returns = !!lastDay && !!base && capReturns(valuesOf(next), base);
  const lines = [
    `${
      grant.by
    } approved your request on ${projectId}: the monthly threshold is ${money(
      next.monthlyThreshold,
      currency,
    )}.`,
    ...(next.monthlyThreshold === grant.requestedThreshold
      ? []
      : [`You asked for ${money(grant.requestedThreshold, currency)}.`]),
    ...(expiresOn ? [`It holds until ${expiresOn} included.`] : []),
    ...(returns ? [returning(lastDay!, base!, grant.spent, currency)] : []),
    ...(waitsForMerge
      ? ['The hard cap applies once its change request is merged.']
      : []),
  ];
  const soon =
    !!lastDay &&
    lastDay <= addDays(billingDay(now), settings.capReturnReminderDays);
  await tx.decisions.record({
    requestId: grant.requestId,
    projectId,
    approvedThreshold: next.monthlyThreshold,
    approvedCapMode: next.capMode,
    approvedMarginPct: next.hardCapMarginPct,
    expiresOn,
    previous: base,
    savedAt: now,
    // Told in the approval mail: no second mail for an end that close.
    remindedAt: returns && soon ? now : null,
    mail: {
      to: grant.requester,
      ...(returns ? { cc: settings.finopsRecipients } : {}),
      subject: `Budget exception approved for ${projectId}`,
      text: shadowed(lines, settings.shadow),
    },
  });
  for (const d of running) {
    await tx.decisions.owe(d.requestId, {
      to: d.mail.to,
      subject: `Budget exception of ${projectId} was replaced`,
      text: shadowed(
        [
          `${
            grant.by
          } approved a later exception on ${projectId}: the monthly threshold is ${money(
            next.monthlyThreshold,
            currency,
          )} ${
            expiresOn
              ? `until ${expiresOn} included. Yours was given until ${d.expiresOn}.`
              : `without a last day. Yours, given until ${d.expiresOn}, no longer brings anything back.`
          }`,
        ],
        settings.shadow,
      ),
    });
  }
  return waitsForMerge;
}

async function endOne(deps: ExpiryDeps, d: Decision): Promise<void> {
  const now = deps.now();
  const today = billingDay(now);
  const spent = await spendToDate(deps.store, d.projectId, now);
  await deps.writes(async tx => {
    await tx.capGate.lock(d.projectId);
    if (!(await tx.decisions.end(d.requestId, now))) return;
    const current = await tx.store.getPolicy(d.projectId);
    const saidSince =
      !current || current.updatedAt.getTime() !== d.savedAt?.getTime();
    let restored: number | null = null;
    let lines: string[];
    if (saidSince) {
      lines = [
        `The exception on ${d.projectId} was given until ${
          d.expiresOn
        }. The policy was saved again since it was approved and stays: the monthly threshold is ${
          current
            ? money(current.monthlyThreshold, current.currency)
            : 'not set'
        }.`,
      ];
    } else {
      // The others that the saved policy comes from, those ending today included.
      const others = (await tx.decisions.active(d.projectId)).filter(
        o => o.savedAt?.getTime() === current.updatedAt.getTime(),
      );
      const later = others.filter(o => o.expiresOn! >= today).pop();
      const target: Values | null = later
        ? {
            monthlyThreshold: later.approvedThreshold!,
            capMode: later.approvedCapMode!,
            hardCapMarginPct: later.approvedMarginPct,
            savedByAdmin: true,
          }
        : d.previous ?? ceilingOf(current.environment, deps.environments);
      const same =
        !!target &&
        JSON.stringify(target) === JSON.stringify(valuesOf(current));
      let waits = false;
      if (target && !same) {
        const next = {
          ...current,
          ...target,
          updatedBy: EXPIRY_ACTOR,
          updatedAt: now,
        };
        waits = await savePolicy(tx, next, {
          capAppliesOn: deps.capAppliesOn,
          actor: EXPIRY_ACTOR,
          now,
        });
        await tx.decisions.retouch(
          others.map(o => o.requestId),
          now,
        );
        await tx.outbox.queueBudgetSync(d.projectId, now);
        restored = target.monthlyThreshold;
      }
      const threshold = money(
        target?.monthlyThreshold ?? current.monthlyThreshold,
        current.currency,
      );
      if (!target) {
        lines = [
          `The exception on ${d.projectId} was given until ${d.expiresOn}, and no ceiling is configured to go back to: the threshold is unchanged. Ask FinOps.`,
        ];
      } else {
        lines = [
          `The exception on ${d.projectId} was given until ${d.expiresOn}.`,
          later
            ? `The monthly threshold is ${threshold}: a later exception holds until ${later.expiresOn} included.`
            : `The monthly threshold is back to ${threshold}.`,
          ...(!same && capReturns(valuesOf(current), target)
            ? [returning(today, target, spent, current.currency)]
            : []),
          ...(waits
            ? ['The hard cap applies once its change request is merged.']
            : []),
        ];
      }
    }
    await tx.audit.append({
      actor: EXPIRY_ACTOR,
      action: 'threshold_request.expire',
      target: d.projectId,
      dryRun: false,
      details: { requestId: d.requestId, expiresOn: d.expiresOn, restored },
    });
    await tx.decisions.owe(d.requestId, {
      to: d.mail.to,
      subject: `Budget exception of ${d.projectId} has ended`,
      text: shadowed(lines, deps.settings.shadow),
    });
  });
}

export async function expireApprovals(deps: ExpiryDeps): Promise<void> {
  for (const d of await deps.decisions.due(billingDay(deps.now()))) {
    try {
      await endOne(deps, d);
    } catch (e) {
      deps.logger.warn(
        `exception of request ${d.requestId} not ended: ${errorSummary(e)}`,
      );
    }
  }
}

/** The values the end of `d` brings back, or null when it changes nothing. */
function comingBack(
  d: Decision,
  running: Decision[],
  current: ProjectPolicy,
): Values | null {
  const chain = running.filter(
    o =>
      o.projectId === d.projectId &&
      o.savedAt?.getTime() === current.updatedAt.getTime(),
  );
  if (!chain.some(o => o.requestId === d.requestId)) return null;
  const after = addDays(d.expiresOn!, 1);
  const later = chain.filter(o => o.expiresOn! >= after).pop();
  return later ? null : d.previous;
}

/** Tells FinOps and the requester, some days before, that a hard cap comes back. */
export async function remindReturningCaps(deps: ExpiryDeps): Promise<void> {
  const now = deps.now();
  const until = addDays(billingDay(now), deps.settings.capReturnReminderDays);
  const running = await deps.decisions.running();
  for (const d of running) {
    const lastDay = addDays(d.expiresOn!, 1);
    if (d.remindedAt || lastDay > until) continue;
    try {
      const current = await deps.store.getPolicy(d.projectId);
      const back = current && comingBack(d, running, current);
      if (!current || !back || !capReturns(valuesOf(current), back)) continue;
      if (!(await deps.decisions.claimReminder(d.requestId, now))) continue;
      const spent = await spendToDate(deps.store, d.projectId, now);
      const mail: DecisionMail = {
        to: d.mail.to,
        subject: `Hard cap of ${d.projectId} comes back on ${lastDay}`,
        text: shadowed(
          [
            `The exception on ${d.projectId} is given until ${d.expiresOn}.`,
            returning(lastDay, back, spent, current.currency),
          ],
          deps.settings.shadow,
        ),
      };
      const sent = await deps.notifications.send({
        to: [mail.to, ...deps.settings.finopsRecipients],
        subject: mail.subject,
        text: mail.text,
        topic: 'spend.request',
        severity: 'normal',
      });
      if (sent.status === 'failed') {
        await deps.decisions.releaseReminder(d.requestId);
        deps.logger.warn(
          `reminder of request ${d.requestId} not sent yet: ${
            sent.error ?? 'unknown'
          }`,
        );
      }
    } catch (e) {
      await deps.decisions.releaseReminder(d.requestId).catch(() => {});
      deps.logger.warn(
        `reminder of request ${d.requestId} not sent yet: ${errorSummary(e)}`,
      );
    }
  }
}
