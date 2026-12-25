import {
  CapRecord,
  environmentGate,
  hardCapStatus,
  planCap,
} from './enforcement';

const now = new Date('2026-11-16T12:00:00Z');
const cap = (over: Partial<CapRecord> = {}): CapRecord => ({
  periodKey: '2026-11',
  capAmount: 120,
  provider: 'webhook',
  status: 'enforced',
  shadow: false,
  attempts: 1,
  nextAttemptAt: null,
  ...over,
});
const plan = (
  records: CapRecord[],
  over: Partial<Parameters<typeof planCap>[0]> = {},
) =>
  planCap({
    records,
    periodKey: '2026-11',
    capAmount: 120,
    provider: 'webhook',
    shadow: false,
    now,
    maxAttempts: 3,
    ...over,
  });

describe('planCap: one cap per crossing', () => {
  it('creates a cap for a first crossing', () => {
    expect(plan([])).toEqual({ action: 'create' });
  });

  it('does nothing while a cap is in force, whatever its month or amount', () => {
    expect(plan([cap()])).toEqual({ action: 'none' });
    expect(plan([cap({ periodKey: '2026-10' })])).toEqual({ action: 'none' });
    expect(plan([cap()], { capAmount: 90 })).toEqual({ action: 'none' });
  });

  it.each(['applying', 'unknown'] as const)(
    'calls again for the same record left %s (lost answer, crashed replica), once it is due and not beyond the attempts',
    status => {
      const left = cap({ status });
      expect(plan([left])).toEqual({ action: 'retry', record: left });
      expect(
        plan([cap({ status, nextAttemptAt: new Date(now.getTime() + 1) })]),
      ).toEqual({ action: 'none' });
      expect(plan([cap({ status, attempts: 3 })])).toEqual({ action: 'none' });
    },
  );

  it('does not call again for another amount or provider than the record that is in doubt', () => {
    expect(plan([cap({ status: 'unknown' })], { capAmount: 200 })).toEqual({
      action: 'none',
    });
    expect(plan([cap({ status: 'unknown' })], { provider: 'dry-run' })).toEqual(
      { action: 'none' },
    );
  });

  it('retries a refused call, a bounded number of times', () => {
    const failed = cap({ status: 'failed' });
    expect(plan([failed])).toEqual({ action: 'retry', record: failed });
    expect(plan([cap({ status: 'failed', attempts: 3 })])).toEqual({
      action: 'none',
    });
  });

  it('does not put back a cap somebody lifted, unless the cap amount rose or the month changed', () => {
    const lifted = cap({ status: 'lifted' });
    expect(plan([lifted])).toEqual({ action: 'none' });
    expect(plan([lifted], { capAmount: 100 })).toEqual({ action: 'none' });
    expect(plan([lifted], { capAmount: 121 })).toEqual({ action: 'create' });
    expect(plan([lifted], { periodKey: '2026-12' })).toEqual({
      action: 'create',
    });
  });

  it.each(['applying', 'unknown'] as const)(
    'never asks to enforce a %s record again once its lift was asked',
    status => {
      expect(plan([cap({ status, liftRequestedAt: now })])).toEqual({
        action: 'none',
      });
    },
  );

  it.each(['failed', 'dry_run'] as const)(
    'leaves a %s record whose lift was asked, and uses a new one for a later crossing',
    status => {
      expect(plan([cap({ status, liftRequestedAt: now })])).toEqual({
        action: 'create',
      });
    },
  );

  it('holds the lift of an earlier month through the month it was made in, until the cap amount is raised', () => {
    const old = cap({
      periodKey: '2026-10',
      status: 'lifted',
      liftedAt: now,
    });
    expect(plan([old])).toEqual({ action: 'none' });
    expect(plan([old], { capAmount: 121 })).toEqual({ action: 'create' });
    expect(plan([old], { periodKey: '2026-12' })).toEqual({
      action: 'create',
    });
  });

  it('holds up to the cap amount the policy had when it was lifted', () => {
    const lifted = cap({ status: 'lifted', liftedAt: now, heldUpTo: 240 });
    expect(plan([lifted], { capAmount: 240 })).toEqual({ action: 'none' });
    expect(plan([lifted], { capAmount: 241 })).toEqual({ action: 'create' });
  });

  it('does not turn a record a provider was asked about into a shadow one', () => {
    expect(plan([cap({ status: 'failed' })], { shadow: true })).toEqual({
      action: 'none',
    });
  });

  it('records a shadow crossing once, and applies it when the plugin turns active', () => {
    const dry = cap({ status: 'dry_run', shadow: true });
    expect(plan([dry], { shadow: true })).toEqual({ action: 'none' });
    expect(plan([dry])).toEqual({ action: 'retry', record: dry });
  });

  it('does not call the dry-run provider again for a crossing it already recorded', () => {
    const dry = cap({ status: 'dry_run', provider: 'dry-run' });
    expect(plan([dry], { provider: 'dry-run' })).toEqual({ action: 'none' });
    expect(plan([dry])).toEqual({ action: 'retry', record: dry });
  });
});

describe('hardCapStatus: a hard cap is never read as active when nothing enforces it', () => {
  const ok = {
    shadowMode: false,
    billingExport: true,
    simulatedSpend: false,
    provider: { id: 'webhook', ready: true },
    check: { checkedAt: now, refused: null },
    now,
    maxCheckAgeHours: 24,
  };
  it('is enforced only when everything needed is there', () => {
    expect(hardCapStatus(ok)).toEqual({ enforced: true });
  });

  it.each([
    ['shadow', { shadowMode: true }],
    ['no_billing_export', { billingExport: false }],
    ['simulated_spend', { simulatedSpend: true }],
    ['provider_unavailable', { provider: { id: 'webhook', ready: false } }],
    ['dry_run_provider', { provider: { id: 'dry-run', ready: true } }],
    ['not_checked', { check: undefined }],
    [
      'not_checked',
      {
        check: {
          checkedAt: new Date(now.getTime() - 25 * 3_600_000),
          refused: null,
        },
      },
    ],
    ['stale_export', { check: { checkedAt: now, refused: 'stale_export' } }],
    ['environment', { environmentGap: 'environment' }],
    ['environment_changed', { environmentGap: 'environment_changed' }],
    ['environment_unknown', { environmentGap: 'environment_unknown' }],
    ['configuration', { configurationProblem: true }],
    ['currency', { currencyMismatch: true }],
  ])('is not enforced: %s', (reason, over) => {
    expect(hardCapStatus({ ...ok, ...(over as object) })).toEqual({
      enforced: false,
      reason,
    });
  });

  it.each([
    ['cap_unconfirmed', cap({ status: 'unknown' })],
    ['cap_unconfirmed', cap({ status: 'applying' })],
    ['cap_failed', cap({ status: 'failed' })],
    ['lifted', cap({ status: 'lifted' })],
  ])('tells the state of this crossing: %s', (reason, record) => {
    expect(
      hardCapStatus({
        ...ok,
        crossing: { records: [record], periodKey: '2026-11', capAmount: 120 },
      }),
    ).toEqual({ enforced: false, reason });
  });

  it.each(['enforced', 'unknown'] as const)(
    'a %s cap whose lift was asked is not said to be enforced',
    status => {
      expect(
        hardCapStatus({
          ...ok,
          crossing: {
            records: [cap({ status, liftRequestedAt: now })],
            periodKey: '2026-11',
            capAmount: 120,
          },
        }),
      ).toEqual({ enforced: false, reason: 'lift_unconfirmed' });
    },
  );

  it('a provider that answered dry_run while active stops nothing', () => {
    expect(
      hardCapStatus({
        ...ok,
        crossing: {
          records: [cap({ status: 'dry_run' })],
          periodKey: '2026-11',
          capAmount: 120,
        },
      }),
    ).toEqual({ enforced: false, reason: 'dry_run_provider' });
  });

  it('a cap in force is enforced, also when the plugin went back to shadow since', () => {
    expect(
      hardCapStatus({
        ...ok,
        shadowMode: true,
        crossing: { records: [cap()], periodKey: '2026-11', capAmount: 120 },
      }),
    ).toEqual({ enforced: true });
  });
});

describe('environmentGate: the environment of the moment decides', () => {
  const environments = {
    dev: { allowedCapModes: 'soft_or_hard' as const },
    prod: { allowedCapModes: 'soft_only' as const },
  };
  const gate = (saved: string | null, current: string | undefined) =>
    environmentGate({ saved, current, environments: environments as any });
  it('passes when the environment is the one the policy was saved in', () => {
    expect(gate('dev', 'dev')).toBeNull();
  });
  it.each([
    ['environment_unknown', 'dev', undefined],
    ['environment_changed', 'dev', 'prod'],
    ['environment_changed', null, 'dev'],
    ['environment', 'prod', 'prod'],
    ['environment', 'gone', 'gone'],
  ])('%s (saved %s, now %s)', (reason, saved, current) => {
    expect(gate(saved, current)).toBe(reason);
  });
});
