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
  appliesOn,
  billingDay,
  bringsHardCapBack,
  DatedException,
  EnvironmentPolicy,
  hardCapReturns,
  stopsAt,
} from '@gcp-backstage/backstage-plugin-gcp-spend-protection-common';
import type {
  Decision,
  DecisionMail,
  PreviousPolicy,
  RequestDecisions,
} from '../store/RequestDecisions';
import { savePolicy } from '../store/savePolicy';
import type { CapGateStore } from '../store/CapGateStore';
import type {
  ProjectPolicy,
  SpendStore,
  ThresholdRequest,
} from '../store/SpendStore';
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

/** What a dated approval gives, as the engine reads it. */
export const datedOf = (d: Decision): DatedException<Values> => ({
  expiresOn: d.expiresOn!,
  values: {
    monthlyThreshold: d.approvedThreshold!,
    capMode: d.approvedCapMode!,
    hardCapMarginPct: d.approvedMarginPct,
    savedByAdmin: true,
  },
});

const SHADOW =
  'The plugin runs in shadow mode: this is recorded in Backstage, nothing is written outside it and no cap acts.';

/** What earlier versions wrote in a held mail when they wrote it. */
const WRITTEN_BEFORE = [
  SHADOW,
  'The plugin runs in shadow mode: nothing is written outside Backstage.',
];

/** The text as it leaves: whether it says shadow mode is what holds at that moment, not when it was written. */
export const asSent = (text: string, shadow: boolean) =>
  [
    ...text.split('\n').filter(line => !WRITTEN_BEFORE.includes(line)),
    ...(shadow ? [SHADOW] : []),
  ].join('\n');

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
    /** The other approvers, when `by` asked for it: they are told. */
    others: string[];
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

  const today = billingDay(now);
  // Every hard cap the ends of these exceptions bring back, this one's or an earlier one's.
  const returns = expiresOn
    ? hardCapReturns(
        [...running.map(datedOf), { expiresOn, values: valuesOf(next) }],
        base,
        today,
      )
    : [];
  const own = grant.requester === grant.by;
  const cc = [
    ...new Set([
      ...(returns.length ? settings.finopsRecipients : []),
      ...grant.others,
    ]),
  ].filter(r => r !== grant.requester);
  const lines = [
    `${grant.by} approved ${
      own ? 'their own' : 'your'
    } request on ${projectId}: the monthly threshold is ${money(
      next.monthlyThreshold,
      currency,
    )}.`,
    ...(next.monthlyThreshold === grant.requestedThreshold
      ? []
      : [
          `${own ? 'They' : 'You'} asked for ${money(
            grant.requestedThreshold,
            currency,
          )}.`,
        ]),
    ...(expiresOn ? [`It holds until ${expiresOn} included.`] : []),
    ...returns.map(r => returning(r.day, r.values, grant.spent, currency)),
    ...(waitsForMerge
      ? ['The hard cap applies once its change request is merged.']
      : []),
  ];
  const noticeFrom = addDays(today, settings.capReturnReminderDays);
  const toldHere =
    !!expiresOn &&
    returns.some(r => r.day === addDays(expiresOn, 1) && r.day <= noticeFrom);
  await tx.decisions.record({
    requestId: grant.requestId,
    projectId,
    approvedThreshold: next.monthlyThreshold,
    approvedCapMode: next.capMode,
    approvedMarginPct: next.hardCapMarginPct,
    expiresOn,
    previous: base,
    savedAt: now,
    mailWrittenAt: now,
    // Told in the approval mail: no second mail for an end that close.
    remindedAt: toldHere ? now : null,
    mail: {
      to: grant.requester,
      ...(cc.length ? { cc } : {}),
      subject: `Budget exception approved for ${projectId}`,
      text: lines.join('\n'),
    },
  });
  for (const d of running) {
    await tx.decisions.owe(
      d.requestId,
      {
        to: d.mail.to,
        subject: `Budget exception of ${projectId} was replaced`,
        text: `${
          grant.by
        } approved a later exception on ${projectId}: the monthly threshold is ${money(
          next.monthlyThreshold,
          currency,
        )} ${
          expiresOn
            ? `until ${expiresOn} included. Yours was given until ${d.expiresOn}.`
            : `without a last day. Yours, given until ${d.expiresOn}, no longer brings anything back.`
        }`,
      },
      now,
    );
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
      const chain = others.map(datedOf);
      const target = appliesOn<Values>(
        today,
        chain,
        d.previous ?? ceilingOf(current.environment, deps.environments),
      );
      const taking = others.find((_, i) => chain[i].values === target);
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
          taking
            ? `The monthly threshold is ${threshold}: another exception of the project holds until ${taking.expiresOn} included.`
            : `The monthly threshold is back to ${threshold}.`,
          ...(bringsHardCapBack(valuesOf(current), target)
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
    await tx.decisions.owe(
      d.requestId,
      {
        to: d.mail.to,
        subject: `Budget exception of ${d.projectId} has ended`,
        text: lines.join('\n'),
      },
      now,
    );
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

/** Tells FinOps and the requesters, some days before, that a hard cap comes back. */
export async function remindReturningCaps(deps: ExpiryDeps): Promise<void> {
  const now = deps.now();
  const today = billingDay(now);
  const until = addDays(today, deps.settings.capReturnReminderDays);
  const running = await deps.decisions.running();
  for (const projectId of new Set(running.map(d => d.projectId))) {
    try {
      const current = await deps.store.getPolicy(projectId);
      if (!current) continue;
      const chain = running.filter(
        d =>
          d.projectId === projectId &&
          d.savedAt?.getTime() === current.updatedAt.getTime(),
      );
      const dated = chain.map(datedOf);
      for (const back of hardCapReturns(
        dated,
        chain[0]?.previous ?? null,
        today,
      )) {
        if (back.day > until) continue;
        const ending = chain.filter(
          d => addDays(d.expiresOn!, 1) === back.day && !d.remindedAt,
        );
        const taking = chain.find((_, i) => dated[i].values === back.values);
        await remind(deps, back, ending, taking, current);
      }
    } catch (e) {
      deps.logger.warn(
        `reminder of ${projectId} not sent yet: ${errorSummary(e)}`,
      );
    }
  }
}

/** One notice for the exceptions that end the day before `back`; released when it did not leave. */
async function remind(
  deps: ExpiryDeps,
  back: { day: string; values: Values },
  ending: Decision[],
  taking: Decision | undefined,
  current: ProjectPolicy,
): Promise<void> {
  const now = deps.now();
  const claimed: Decision[] = [];
  for (const d of ending) {
    if (await deps.decisions.claimReminder(d.requestId, now)) claimed.push(d);
  }
  if (!claimed.length) return;
  const { projectId } = current;
  let problem: string | undefined;
  try {
    const spent = await spendToDate(deps.store, projectId, now);
    const sent = await deps.notifications.send({
      to: [
        ...new Set([
          ...claimed.map(d => d.mail.to),
          ...(taking ? [taking.mail.to] : []),
          ...deps.settings.finopsRecipients,
        ]),
      ],
      subject: `Hard cap of ${projectId} comes back on ${back.day}`,
      text: asSent(
        [
          `An exception on ${projectId} ends with ${claimed[0].expiresOn}.`,
          returning(back.day, back.values, spent, current.currency),
        ].join('\n'),
        deps.settings.shadow,
      ),
      topic: 'spend.request',
      severity: 'normal',
    });
    // As for a decision mail: shadow and `log` end when the operator goes live.
    if (
      sent.status === 'failed' ||
      (sent.status === 'skipped' && sent.reason !== 'no-recipient')
    ) {
      problem = sent.error ?? sent.reason ?? 'unknown';
    }
  } catch (e) {
    problem = errorSummary(e);
  }
  if (problem) {
    for (const d of claimed) {
      await deps.decisions.releaseReminder(d.requestId);
    }
    deps.logger.warn(
      `reminder of request ${claimed[0].requestId} not sent yet: ${problem}`,
    );
  }
}

/**
 * The mail of a decision whose policy was saved again since it was written (held in shadow mode, or by a provider that
 * failed): what was decided, and what holds now. None of the old amounts is repeated as current.
 */
export async function rewritten(
  deps: Pick<ExpiryDeps, 'store' | 'decisions' | 'now' | 'capAppliesOn'> & {
    capGate: Pick<CapGateStore, 'get'>;
  },
  d: Decision,
  request: ThresholdRequest,
  current: ProjectPolicy,
): Promise<DecisionMail> {
  const now = deps.now();
  const { projectId } = d;
  const by = request.decidedBy!;
  const decided = request.status === 'SETTLED' ? 'closed' : 'approved';
  const whose = by === request.requesterEmail ? 'their own' : 'your';
  const amount = money(request.requestedThreshold, current?.currency ?? null);
  // What was approved, which may not be what was asked, and until when.
  const approved =
    request.status === 'APPROVED' && d.approvedThreshold !== null
      ? `${
          d.approvedThreshold === request.requestedThreshold
            ? ''
            : `, for ${money(d.approvedThreshold, current.currency)}`
        }${
          d.expiresOn
            ? `${
                d.approvedThreshold === request.requestedThreshold ? ',' : ''
              } until ${d.expiresOn}${
                d.expiresOn < billingDay(now) ? '' : ' included'
              }`
            : ''
        }`
      : '';
  const lines = [
    `${by} ${decided} ${whose} request of ${amount} on ${projectId} on ${billingDay(
      request.decidedAt!,
    )}${approved}.`,
  ];
  const row = await deps.capGate.get(projectId);
  const held = row?.inForce;
  const stop = stopsAt(current);
  const stopping = held ? stopsAt(held) : null;
  const saidNow = `This message was not sent then, and the policy has been saved since: the monthly threshold is now ${money(
    current.monthlyThreshold,
    current.currency,
  )}`;
  // A saved cap that waits for the merge of its budget file is not the one that stops.
  if (held && stopping !== stop) {
    const until =
      stopping === null
        ? 'Until then no hard cap is in force.'
        : `Until then the hard cap in force stops the project at ${money(
            stopping,
            current.currency,
          )}.`;
    const refused = row!.problem?.kind === 'closed';
    const saved =
      stop === null
        ? 'The hard cap was turned off'
        : `It was saved with a hard cap that would stop the project at ${money(
            stop,
            current.currency,
          )}`;
    lines.push(
      `${saidNow}.`,
      refused
        ? `${saved}; the change request was closed without a merge, so it does not apply. ${until.replace(
            'Until then ',
            '',
          )}`
        : `${saved}, which waits for the merge of its change request. ${until}`,
    );
  } else {
    lines.push(
      `${saidNow}${
        stop === null
          ? '.'
          : `, with a hard cap that stops the project at ${money(
              stop,
              current.currency,
            )}.`
      }`,
    );
  }
  const { running, base } = inForce(
    await deps.decisions.active(projectId),
    current,
  );
  if (running.length) {
    const spent = await spendToDate(deps.store, projectId, now);
    for (const r of hardCapReturns(
      running.map(datedOf),
      base,
      billingDay(now),
    )) {
      lines.push(returning(r.day, r.values, spent, current.currency));
      if (deps.capAppliesOn === 'merge') {
        lines.push(
          'A hard cap that comes back applies once its change request is merged.',
        );
      }
    }
  }
  return {
    ...d.mail,
    subject: `Your budget request on ${projectId}: the policy changed since`,
    text: lines.join('\n'),
  };
}
